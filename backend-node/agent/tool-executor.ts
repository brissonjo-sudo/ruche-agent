import { acceptAddresses, recordSeenAddresses } from './address-check';
import { randomUUID } from 'crypto';
import { reviewAction } from './action-reviewer';
import { approvalFor, canAlwaysAllow } from './approvals';
import { withCommandContext } from './command-protection';
import { isWindows } from './platform';
import { windowsUnrestrictedCommand } from './windows-protection-policy';
import { BrokenArguments } from './guards/broken-arguments';
import { duplicateDocumentHint, ReadFiles, rememberCreatedDocument } from './guards/duplicates';
import { LockedFiles } from './guards/locked-files';
import { acceptRun, isCommand, recordWrittenCode, runKey } from './outside-influence';
import { RepeatedCalls } from './guards/repeated-calls';
import { TodoList } from './guards/todo-list';
import {
  buildSecurityConfirmationReason,
  buildSecurityNoticeText,
  detectPromptInjection,
  isExternalContentSubagent,
  isHighImpactTool,
  isUntrustedContentTool,
  readsFromOutside,
  recordTurnTaint,
  wrapUntrustedDataForModel,
  type PromptInjectionTaintState
} from './prompt-injection';
import type { ChatMessage } from './providers';
import { containsHiddenSecret, HIDDEN_SECRET } from './secret-scrub';
import { SUBAGENT_DISPATCH } from './subagent-dispatch';
import {
  CATEGORY_STUB_NAMES,
  firstSentence,
  getSubagentOnlyToolOwners,
  paramSignature,
  TOOL_CATEGORIES,
  type TurnTools
} from './tool-selection';
import { imageFileToDataUrl, runTool, type ToolDef } from './tools';
import { actionEvent, observationEvent, reviewEvent, statusEvent } from './turn-events';
import type { EmittedEvent, RunTurnOptions } from './turn-types';

// Maps a built-in tool name to the ActionEvent/ObservationEvent "kind" the
// frontend uses to pick an icon and label (see conversation-events.ts's
// iconForAction) -- anything not listed here (an MCP tool) is handled
// separately by its own McpAction/McpObservation kind at the call site.
const TOOL_ACTION_KINDS: Record<string, { action: string; observation: string }> = {
  execute_command: { action: 'ExecuteBashAction', observation: 'ExecuteBashObservation' },
  read_file: { action: 'FileEditorAction', observation: 'FileEditorObservation' },
  write_file: { action: 'FileEditorAction', observation: 'FileEditorObservation' },
  read_skill: { action: 'FileEditorAction', observation: 'FileEditorObservation' },
  list_directory: { action: 'FileEditorAction', observation: 'FileEditorObservation' },
  web_search: { action: 'BrowserAction', observation: 'BrowserObservation' },
  search_images: { action: 'BrowserAction', observation: 'BrowserObservation' },
  open_application: { action: 'ExecuteBashAction', observation: 'ExecuteBashObservation' },
  take_screenshot: { action: 'BrowserAction', observation: 'BrowserObservation' }
};

export type McpConnection = {
  tools: ToolDef[];
  stubTools: ToolDef[];
  toolsByStub: Map<string, ToolDef[]>;
  callTool: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>;
  closeAll: () => Promise<void>;
};

export type PendingToolCall = {
  id: string;
  function: { name: string; arguments: Record<string, unknown> };
  extraContent?: unknown;
};

type Args = Record<string, unknown>;

// Explicit bug found live 2026-08-09: the identical-call guard below only
// catches an EXACT repeat (same tool, same args) -- it never fires on a
// model cycling through DIFFERENT stub groups over and over (navigation,
// then power_query, then schema_lecture, then back to navigation...),
// each individual call technically "new" so nothing ever flags it. Seen
// live: 30+ stub-reveal calls across ~90 seconds, cycling the same ~9
// groups repeatedly, never once calling the direct tool --
// already sitting, unused, directly in its tool list the entire time.
// Worse, every reveal permanently GROWS nativeTools (see the two
// interceptions below) and never shrinks it, so the longer this runs the
// closer the turn gets to the exact "too many tools -> unreliable
// response" ceiling this whole stub system exists to avoid -- the
// failure mode compounds itself. A hard cap on total reveals per turn is
// the actual circuit breaker: once hit, no more groups get revealed at
// all, and the refusal explicitly re-lists the always-available direct
// tools (the direct tool etc.) instead of another stub name,
// forcing the model back toward what it already has instead of one more
// place to look. 6 is deliberately generous -- no legitimate single-file
// task in this whole session's live testing has needed more than 3-4
// distinct groups.
const MAX_STUB_REVEALS_PER_TURN = 6;
const FILE_PATH_PATTERN = /[A-Za-z]:\\[^"'\n]+?\.(docx|xlsx|pptx|pdf|png|csv|md|json)\b/gi;

// The single door every tool call goes through: guards, approval, execution,
// then what the model and the person see of the result. One instance per
// executor pass; the state it holds is about that pass only.
export class ToolExecutor {
  lastToolResult: string | null = null;

  #opts: RunTurnOptions;
  #mcp: McpConnection;
  #tools: TurnTools;
  #taint: PromptInjectionTaintState;
  #onEvent: (event: EmittedEvent) => void;
  #roleLabel: string | undefined;
  #messages: ChatMessage[];

  #todo: TodoList;
  #brokenArguments: BrokenArguments;
  #lockedFiles: LockedFiles;
  #readFiles = new ReadFiles();
  #repeatedCalls = new RepeatedCalls();
  #stubReveals = 0;
  // Explicit bug found live 2026-08-16: a task like "ajoute un graphique
  // au rapport qu'on vient de créer" sent to call_office_agent/
  // call_visuals_agent with only that sentence as `task` -- the sub-agent
  // has NO memory of this conversation, so it had no idea which file
  // "qu'on vient de créer" meant and went spelunking with
  // Get-ChildItem -Recurse across the whole disk looking for candidates.
  // Every real tool result this loop sees is scanned for an embedded
  // absolute file path; anything found is remembered here and appended
  // (see recentFilesContext() below) to whichever sub-agent is called
  // next, so it gets the exact path instead of guessing or searching.
  // 2026-08-20: was deliberately scoped to Office/Visuals only -- now
  // applies uniformly to every entry in SUBAGENT_DISPATCH below (see its
  // own doc comment), since there was never a real reason a the app or
  // Emailing task couldn't also chain off an earlier-produced file, only
  // that nobody had copy-pasted this specific wiring into their block.
  #recentlyCreatedFiles: string[] = [];
  // Collected during the loop below, flushed AFTER every tool result for
  // this turn's calls has been pushed (not interleaved mid-loop) -- some
  // providers (OpenAI, Anthropic) require every tool_calls entry to be
  // immediately followed by its own matching tool-result message with no
  // other message in between, so this can't be pushed until the whole
  // batch of tool results is done.
  #pendingScreenshots: string[] = [];

  constructor(context: {
    opts: RunTurnOptions;
    mcp: McpConnection;
    tools: TurnTools;
    taint: PromptInjectionTaintState;
    onEvent: (event: EmittedEvent) => void;
    roleLabel: string | undefined;
    messages: ChatMessage[];
  }) {
    this.#opts = context.opts;
    this.#mcp = context.mcp;
    this.#tools = context.tools;
    this.#taint = context.taint;
    this.#onEvent = context.onEvent;
    this.#roleLabel = context.roleLabel;
    this.#messages = context.messages;
    this.#todo = new TodoList(context.opts.conversationId);
    this.#brokenArguments = new BrokenArguments(this.#todo);
    this.#lockedFiles = new LockedFiles(context.opts.conversationId);
  }

  // Runs every call of one model reply, in order, and adds the reply and the
  // results to the messages.
  async runCalls(calls: PendingToolCall[], assistantText: string): Promise<void> {
    this.#repeatedCalls.observeReply(calls, this.lastToolResult, (error) =>
      this.#onEvent({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        kind: 'AgentErrorEvent',
        source: 'environment',
        agent_role: this.#roleLabel,
        error
      })
    );
    this.#messages.push({ role: 'assistant', content: assistantText, tool_calls: calls });
    this.#pendingScreenshots = [];
    for (const call of calls) await this.#runCall(call);
    if (this.#pendingScreenshots.length > 0) {
      this.#messages.push({
        role: 'user',
        content:
          'Here is the screenshot just taken (shown above) -- look at it to verify what is actually on screen ' +
          'before continuing, instead of assuming an action worked.',
        images: this.#pendingScreenshots
      });
    }
  }

  // Ends a call that has its action card, with a text instead of a result.
  //
  // Explicit bug found live 2026-08-09: this stub-reveal branch used
  // to leave lastToolResult untouched (only the real dispatch path
  // below updated it), so when the model went silent (empty-response
  // fallback) right after opening a catalog/category stub, the
  // fallback surfaced a STALE, unrelated earlier tool result instead
  // of this stub's own reveal -- or worse, instead of a real refusal
  // that happened right before it. Concretely: the model tried a custom visual, got
  // refused, opened this stub looking for another way, went silent,
  // and the fallback text showed an old "Todo list updated" echo
  // with zero indication anything had failed -- which is exactly
  // why the NEXT turn confidently marked the still-unfinished visual
  // as done. Every hard-precondition/stub-reveal branch in this loop
  // now sets lastToolResult so the fallback always reflects whatever
  // ACTUALLY happened last, not just the last real tool dispatch.
  #reply(actionId: string, text: string, textForModel = text): void {
    this.#onEvent(observationEvent(actionId, this.#roleLabel, text));
    this.#messages.push({ role: 'tool', content: textForModel, tool_call_id: actionId });
    this.lastToolResult = text;
  }

  // Same, for a call stopped before its action card was shown.
  #refuse(actionId: string, toolName: string, action: Args, text: string): void {
    this.#onEvent(actionEvent(actionId, this.#roleLabel, toolName, action));
    this.#reply(actionId, text);
  }

  async #runCall(call: PendingToolCall): Promise<void> {
    const actionId = call.id;
    const toolName = call.function.name;
    const args = call.function.arguments;
    const isMcp = this.#mcp.tools.some((t) => t.function.name === toolName);

    const broken = this.#brokenArguments.check(toolName, args, this.lastToolResult);
    if (broken) {
      const action = toolName === 'update_todo_list' ? this.#todo.snapshotAction() : { kind: 'FileEditorAction' };
      return this.#refuse(actionId, toolName, action, broken);
    }
    const redundant =
      duplicateDocumentHint(this.#opts.conversationId, toolName, args) ?? this.#readFiles.alreadyReadHint(toolName, args);
    if (redundant) return this.#refuse(actionId, toolName, { kind: 'FileEditorAction', path: args.path }, redundant);
    if (toolName === 'update_todo_list') {
      const nudge = this.#todo.prepareUpdate(args);
      if (nudge) return this.#refuse(actionId, toolName, { kind: 'FileEditorAction', ...args }, nudge);
    }
    // 2026-08-20, explicit user report: asked for an infographic, got a
    // clarifying question whose OWN options list included an "Autre"
    // choice -- right next to the UI's OWN always-added "Autre" button
    // (ConversationScreen.svelte, same "Autre" free-text affordance
    // this app's own AskUserQuestion tool provides itself) -- two
    // "Autre"s, one a real option card, one free text. The tool's own
    // schema already says this explicitly ("Never include a manual
    // 'other/something else' option -- the UI adds one automatically"),
    // same wording this coding session's own AskUserQuestion tool
    // uses -- a weak model not reliably following an already-explicit
    // instruction is the same class of gap this whole session's other
    // fixes moved from prose to code. Stripped here, in code, right
    // before the option list is ever shown, rather than trusted to the
    // model's own compliance.
    if (toolName === 'ask_clarifying_question' && Array.isArray(args.options)) {
      const OTHER_LABEL_PATTERN = /^(autres?|autre chose|quelque chose d'?autre|other[s]?|something else)\s*[.:!]?$/i;
      const filtered = (args.options as Array<{ label?: unknown }>).filter(
        (o) => !(typeof o?.label === 'string' && OTHER_LABEL_PATTERN.test(o.label.trim()))
      );
      if (filtered.length >= 2) args.options = filtered;
    }

    const injectionGuardActive = this.#taint.suspected && isHighImpactTool(toolName, isMcp);
    // No "always allow" while an injection is suspected: that answer
    // would be given on the attacker's terms.
    const offerAlwaysAllow =
      !injectionGuardActive && !this.#opts.confirmationMode && canAlwaysAllow(toolName, args, isMcp);
    const windowsFullAccess = isWindows && windowsUnrestrictedCommand(toolName, args, isMcp);

    this.#onEvent({
      id: actionId,
      timestamp: new Date().toISOString(),
      kind: 'ActionEvent',
      source: 'agent',
      agent_role: this.#roleLabel,
      tool_name: toolName,
      ...(injectionGuardActive ? { security_risk: 'HIGH' } : {}),
      ...(offerAlwaysAllow ? { can_always_allow: true } : {}),
      thought: injectionGuardActive
        ? [{ type: 'text', text: buildSecurityConfirmationReason(toolName, this.#taint) }]
        : windowsFullAccess
          ? [{ type: 'text', text: 'Cette commande demande un accès sans isolation Windows. / This command requests access without Windows command isolation.' }]
          : [],
      summary:
        toolName === 'authenticate_provider'
          ? (args.provider === 'microsoft' ? 'Connexion Microsoft (Outlook)' : 'Connexion Google (Gmail)')
          : typeof args.command === 'string'
            ? (windowsFullAccess ? '[Sans isolation Windows / no Windows command isolation] ' + args.command : args.command)
            : toolName === 'email_send'
              ? `${toolName} -> ${String(args.to ?? '')} : ${String(args.subject ?? '')}`
            : toolName === 'web_fill'
              ? `${toolName} : ${String(args.text ?? '')}`
            : toolName === 'db_query' && typeof args.sql === 'string'
              ? args.sql
            : typeof args.path === 'string'
              ? args.path
              : typeof args.query === 'string'
                ? args.query
                : typeof args.url === 'string'
                  ? args.url
                  : typeof args.target === 'string'
                    ? args.target
                    : toolName,
      action: {
        kind: isMcp ? 'McpAction' : (TOOL_ACTION_KINDS[toolName]?.action ?? 'FileEditorAction'),
        ...args
      }
    });

    if (toolName === 'ask_clarifying_question') return this.#askQuestion(actionId);
    if (SUBAGENT_DISPATCH.some((entry) => entry.toolName === toolName)) return this.#runSubagent(actionId, toolName, args);

    const hint =
      this.#nameOnlyHint(toolName) ??
      this.#revealGroup(toolName) ??
      this.#subagentOwnedHint(toolName) ??
      (isHighImpactTool(toolName, isMcp) ? this.#hiddenSecretRefusal(args) : null);
    if (hint) return this.#reply(actionId, hint);

    const run = runKey(args, this.#opts.workspaceDir);
    const person = this.#opts.personMessages ?? [];
    const needed =
      this.#opts.confirmationMode || toolName === 'authenticate_provider' || injectionGuardActive
        ? 'person'
        : approvalFor(toolName, args, isMcp, {
            workspaceDir: this.#opts.workspaceDir,
            projectDirs: [this.#opts.workspaceDir, ...(this.#opts.projectDirs ?? [])],
            readFromOutside: Boolean(this.#taint.readFromOutside),
            isAcceptedRun: this.#taint.acceptedRuns?.includes(run),
            personText: person.map((message) => `${message.text}\n${message.after ?? ''}`).join('\n'),
            writtenByPerson: person.map((message) => message.text).join('\n'),
            seenAddresses: this.#taint.seenAddresses
          });
    // What was read tried to give orders: the person decides.
    const approval = needed === 'review' && this.#taint.suspected ? 'person' : needed;
    let acceptedByPerson = false;
    if (approval !== 'none') {
      const reviewed = approval === 'review' && (await this.#review(actionId, toolName, args, isMcp));
      if (!reviewed && !(await this.#askApproval(actionId, toolName, offerAlwaysAllow))) return;
      acceptedByPerson = !reviewed;
      acceptAddresses(this.#taint, toolName, args, isMcp);
      if (this.#taint.readFromOutside && isCommand(toolName)) {
        acceptRun(this.#taint, run);
        this.#onEvent(reviewEvent(actionId, this.#roleLabel, { accepted_run: run }));
      }
    }

    // Placed last, right before the real dispatch, so it never overrides a
    // more specific interception above -- it only catches exact repeats nothing else already
    // redirected.
    const repeat = this.#repeatedCalls.repeatHint(toolName, args);
    if (repeat) return this.#reply(actionId, repeat);
    this.#lockedFiles.stopIfKnownLocked(args);

    await withCommandContext({ projectDirs: this.#opts.projectDirs ?? [], acceptedByPerson }, () =>
      this.#execute(actionId, toolName, args, isMcp)
    );
  }

  // Unconditional -- not gated by confirmationMode, since this isn't a
  // sensitive-action permission gate, it's the model genuinely
  // needing an answer before it can continue. Intercepted here,
  // before the normal tool dispatch further down, since there is no
  // real "execute ask_clarifying_question" step -- the whole point is
  // the pause-for-a-human-answer itself.
  async #askQuestion(actionId: string): Promise<void> {
    this.#onEvent(statusEvent('waiting_for_answer'));
    const answer = await this.#opts.waitForQuestionAnswer(actionId);
    if (this.#opts.abortSignal.aborted) throw new Error('Interrupted by user');
    this.#onEvent(statusEvent('running'));
    const text = `The user answered: ${answer.join(', ')}`;
    this.#onEvent(observationEvent(actionId, this.#roleLabel, text, 'AnswerObservation'));
    this.#messages.push({ role: 'tool', content: text, tool_call_id: actionId });
    this.lastToolResult = text;
  }

  // The reviewer's answer. When it is not a yes, the person is asked.
  async #review(actionId: string, toolName: string, args: Args, isMcp: boolean): Promise<boolean> {
    const review = await reviewAction(this.#opts, { toolName, args, isMcp, newCode: this.#taint.newCode ?? [] });
    if (this.#opts.abortSignal.aborted) throw new Error('Interrupted by user');
    // Without a reason, the reviewer was not consulted or did not answer.
    if (review.allowed || review.reason)
      this.#onEvent(reviewEvent(actionId, this.#roleLabel, { decision: review.allowed ? 'allow' : 'ask', reason: review.reason }));
    return review.allowed;
  }

  // Waits for the person. A refusal is reported to the model here.
  async #askApproval(actionId: string, toolName: string, canAlwaysAllowTool: boolean): Promise<boolean> {
    this.#onEvent(statusEvent('waiting_for_confirmation'));
    const accepted = await this.#opts.waitForConfirmation(actionId, { toolName, canAlwaysAllow: canAlwaysAllowTool });
    if (this.#opts.abortSignal.aborted) throw new Error('Interrupted by user');
    this.#onEvent(statusEvent('running'));
    if (accepted) return true;
    const text = 'The user rejected this action. Do not retry it; ask what they would like instead.';
    this.#onEvent(observationEvent(actionId, this.#roleLabel, text, 'RejectedObservation'));
    this.#messages.push({ role: 'tool', content: text, tool_call_id: actionId });
    this.lastToolResult = text;
    return false;
  }

  // 2026-08-20, explicit user request ("la sychro en global pour ne
  // rien repeter si on a 100 agent d'ici demain"): these 4 dispatch
  // blocks (Emailing/Office/Visuals) used to be near-
  // identical hand-copies -- ~25 lines each, differing only in which
  // runner function to call and (only for Office/Visuals) whether
  // recentFilesContext() was wired in at all. That last part was a
  // real, confirmed gap: Emailing could never see OR
  // contribute to files another sub-agent had just produced, purely
  // because nobody had copy-pasted that specific 2-line addition
  // into their own block yet. Collapsed into ONE mechanism, driven
  // by this list, so every sub-agent gets file-sharing uniformly and
  // adding sub-agent #5 (the user's own stated direction -- "au
  // moins 30 agents de plus", see [[project_coding_agent_planned]])
  // means adding one entry here, not copy-pasting a whole block and
  // hoping nothing is forgotten. This is still the ONLY door to
                  // the model here (see the allTools split in runAgentTurn), so
  // there is nothing left to wander into by mistake -- unchanged by
  // this refactor, just no longer hand-duplicated.
  async #runSubagent(actionId: string, toolName: string, args: Args): Promise<void> {
    const subagentEntry = SUBAGENT_DISPATCH.find((entry) => entry.toolName === toolName)!;
    const task = typeof args.task === 'string' ? args.task : '';
    const resultText = task.trim()
      ? await subagentEntry.run(
          task + this.#todo.contextForSubagent() + this.#recentFilesContext(),
          { ...this.#opts, taintState: this.#taint },
          this.#onEvent
        )
      : subagentEntry.emptyTaskMessage;
    if (readsFromOutside(toolName, false)) this.#taint.readFromOutside = true;
    const mustWrap = Boolean(task.trim()) && (isExternalContentSubagent(toolName) || detectPromptInjection(resultText).detected);
    const wrapped = mustWrap ? wrapUntrustedDataForModel(toolName, resultText, false) : null;
    if (wrapped?.detected) recordTurnTaint(this.#taint, wrapped.signals);
    this.#onEvent(
      observationEvent(
        actionId,
        this.#roleLabel,
        wrapped?.detected ? resultText + buildSecurityNoticeText(wrapped.signals) : resultText
      )
    );
    this.#messages.push({ role: 'tool', content: wrapped ? wrapped.textForModel : resultText, tool_call_id: actionId });
    this.lastToolResult = resultText;
    this.#rememberFiles(resultText);
  }

  #rememberFiles(text: string): void {
    for (const match of text.matchAll(FILE_PATH_PATTERN)) {
      if (!this.#recentlyCreatedFiles.includes(match[0])) this.#recentlyCreatedFiles.push(match[0]);
    }
  }

  #recentFilesContext(): string {
    if (this.#recentlyCreatedFiles.length === 0) return '';
    return (
      '\n\n[Contexte -- fichiers déjà produits/trouvés plus tôt dans cette même tâche, utilise leur chemin ' +
      'exact ci-dessous plutôt que de deviner ou chercher sur le disque] :\n' +
      this.#recentlyCreatedFiles.map((p) => `- ${p}`).join('\n')
    );
  }

  // Explicit follow-up request: a tool shown only by bare name this
  // turn (promptBasedTools.nameOnly, see promptBasedToolInstructions)
  // must never be silently unusable OR run with guessed arguments --
  // both real risks of a small local model matching a name it saw but
  // never got the real parameters for. Intercepted the same way as
  // ask_clarifying_question above: hand back the tool's actual
  // signature instead of dispatching it, so the next turn can call it
  // correctly. Only reachable in the prompt-based path (nativeToolCalling
  // false) -- a native tool-calling provider only ever offers tools it
  // was given the real schema for in the first place.
  #nameOnlyHint(toolName: string): string | null {
    if (!this.#tools.promptBasedTools?.nameOnly.has(toolName)) return null;
    const fullDef = this.#tools.allTools.find((t) => t.function.name === toolName);
    return fullDef
      ? `"${toolName}" exists. Its exact parameters: ${toolName}(${paramSignature(fullDef.function.parameters)}). ` +
        `${fullDef.function.description} Call it again now with the correct arguments.`
      : `No tool named "${toolName}" exists. Check the tool list and use one of those instead, or answer without a tool.`;
  }

  // A tool group doesn't execute anything, it just reveals its real tools'
  // exact signatures and (native tool calling only) splices their real
  // ToolDefs into nativeTools so the very next turn can call them for real --
  // see TOOL_CATEGORIES's doc comment above CORE_TOOL_NAMES for why this
  // exists. MCP catalog servers work the same way, see connectMcpServers's
  // doc comment (mcp.ts) for the bug this closes (105 raw MCP tools
  // dumped into context unconditionally).
  #revealGroup(toolName: string): string | null {
    const category = CATEGORY_STUB_NAMES.has(toolName) ? TOOL_CATEGORIES.find((c) => c.stubName === toolName)! : null;
    const mcpTools = this.#mcp.toolsByStub.get(toolName);
    if (!category && !mcpTools) return null;
    if (this.#stubReveals >= MAX_STUB_REVEALS_PER_TURN) return this.#stubRevealCapMessage();
    this.#stubReveals++;
    const { allTools, nativeTools } = this.#tools;
    const realDefs = category
      ? category.toolNames
          .map((name) => allTools.find((t) => t.function.name === name))
          .filter((t): t is ToolDef => Boolean(t))
      : mcpTools!;
    if (nativeTools) {
      for (const def of realDefs) {
        if (!nativeTools.some((t) => t.function.name === def.function.name)) nativeTools.push(def);
      }
    }
    return (
      (category ? `Outils "${category.label}" disponibles :\n` : `Outils disponibles (${realDefs.length}) :\n`) +
      realDefs
        .map((t) => `- ${t.function.name}(${paramSignature(t.function.parameters)}): ${firstSentence(t.function.description)}`)
        .join('\n') +
      "\nAppelle directement celui qu'il te faut avec les bons arguments."
    );
  }

  #stubRevealCapMessage(): string {
    const directTools = 'the tools already directly in your list, not behind any open_*/call_*_agent stub';
    return (
      `Refused: you've already opened ${MAX_STUB_REVEALS_PER_TURN} tool groups this turn without completing ` +
      'the task -- opening more will not help, this is going in circles, and every group you open makes future ' +
      'responses LESS reliable (more tool schemas loaded at once). STOP exploring groups. Everything you ' +
      `actually need is already directly available, right now, with no group to open first: ${directTools}. ` +
      'Pick the ONE that matches what is still left to do and call it immediately with real arguments.'
    );
  }

  // Office/Visuals tool names never appear in allTools for the main
  // loop anymore (see TOOL_CATEGORIES's doc comment) -- but a native
  // tool-calling model can still occasionally echo a name it
  // remembers from earlier context (condenser summary, a past turn)
  // even though it's no longer in its current schema. Refuse with a
  // redirect to the real door instead of letting dispatch fall
  // through to runTool with no real argument-checking backing it.
  #subagentOwnedHint(toolName: string): string | null {
    const owner = getSubagentOnlyToolOwners()[toolName];
    if (!owner || this.#opts[owner.flag]) return null;
    return (
      `"${toolName}" is not directly callable here -- it now lives behind the ${owner.label} sub-agent, ` +
      `reached only through ${owner.callTool}. Call ${owner.callTool} with a complete, self-contained task ` +
      `description instead of calling "${toolName}" directly -- it has no real arguments here to guess at.`
    );
  }

  // The model only ever saw a placeholder for stored secrets (see
  // hideSecretsInToolResults). Rewriting a file it has just read would
  // replace the real key with that placeholder, so stop the call here.
  #hiddenSecretRefusal(args: Args): string | null {
    if (!containsHiddenSecret(args)) return null;
    return (
      `Refused: the arguments contain ${HIDDEN_SECRET}, a placeholder for a secret the user has stored. ` +
      'Using it would overwrite or replace the real value. Edit only the other parts of the file, reference ' +
      'the secret by name in commands ($env:NAME), or leave it out.'
    );
  }

  async #execute(actionId: string, toolName: string, args: Args, isMcp: boolean): Promise<void> {
    const { workspaceDir, abortSignal, conversationId, provider, model, baseUrl, apiKey } = this.#opts;
    recordWrittenCode(this.#taint, toolName, args, isMcp);
    const result = isMcp
      ? await this.#mcp.callTool(toolName, args, abortSignal)
      : await runTool(toolName, args, workspaceDir, abortSignal, conversationId, { provider, model, baseUrl, apiKey });
    if (readsFromOutside(toolName, isMcp)) this.#taint.readFromOutside = true;
    recordSeenAddresses(this.#taint, toolName, args, isMcp, result);
    this.lastToolResult = result;
    this.#lockedFiles.recordResult(args, result);
    rememberCreatedDocument(conversationId, toolName, args, result);
    this.#rememberFiles(result);

    const wrapped = isUntrustedContentTool(toolName, isMcp) ? wrapUntrustedDataForModel(toolName, result, isMcp) : null;
    if (wrapped?.detected) recordTurnTaint(this.#taint, wrapped.signals);
    const resultForModel = wrapped ? wrapped.textForModel : result;
    this.#repeatedCalls.remember(toolName, args, resultForModel);

    this.#onEvent(
      observationEvent(
        actionId,
        this.#roleLabel,
        wrapped?.detected ? result + buildSecurityNoticeText(wrapped.signals) : result,
        isMcp ? 'McpObservation' : (TOOL_ACTION_KINDS[toolName]?.observation ?? 'FileEditorObservation')
      )
    );
    this.#messages.push({ role: 'tool', content: resultForModel, tool_call_id: actionId });

    if (toolName === 'take_screenshot' && result.startsWith('Screenshot saved to ')) {
      try {
        const filePath = result.slice('Screenshot saved to '.length).trim();
        this.#pendingScreenshots.push(await imageFileToDataUrl(filePath));
      } catch {
        // Vision is a bonus on top of the text result already pushed
        // above -- if the file can't be read back as an image for some
        // reason, the model still has the saved path, just not sight.
      }
    }
  }
}
