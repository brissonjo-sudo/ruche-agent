import os from 'os';
import path from 'path';
import { SYSTEM_NAME, isWindows } from './platform';
import { conversationContinuityPromptBlock, getRelevantPastConversations } from './conversation-relevance';
import { memorySystemPrompt } from './memory-store';
import { UNTRUSTED_DATA_SECURITY_RULE } from './prompt-injection';
import { isIsolationOn } from './sandbox';
import { isProtectionActive, PROTECTION_PROMPT } from './command-protection';
import { getRelevantSkills } from './skill-relevance';
import { db } from '../db';

// Grounds the model in the real machine it's running on -- without this, a
// model asked to open "my downloads file" has no way to know the actual
// Windows username and will invent a placeholder (e.g. "C:\Users\VotreNom\..."),
// then confidently report a file-not-found error instead of admitting it
// doesn't know the path. Real values here plus an explicit "search, don't
// guess" instruction turn that into a working Get-ChildItem search instead.
const homeDir = os.homedir();
export const SYSTEM_FACTS =
  `\n\nSystem info: ${SYSTEM_NAME}, user home directory is ${homeDir} ` +
  `(Desktop: ${path.join(homeDir, 'Desktop')}, Documents: ${path.join(homeDir, 'Documents')}, ` +
  `Downloads: ${path.join(homeDir, 'Downloads')}). ` +
  'Never invent or guess a file path (e.g. a placeholder username). If you don\'t know exactly ' +
  'where a file is, delegate a quick search to call_ruche_code_agent (its code_glob tool, e.g. pattern ' +
  '"**/*name*" from the user\'s home directory) and use the real result, not an assumption. You do not ' +
  'have a direct shell-command tool of your own anymore -- 2026-08-22: any real need to run a shell ' +
  'command now goes through call_ruche_code_agent instead, which offers sandbox_run_command (a ' +
  'disposable, read-only-mounted Docker container -- safe to try anything uncertain in) alongside ' +
  'code_run_command (runs for real, once you are sure). ' +
  'Explicit rule found live 2026-08-14: when creating/saving a file and the user has NOT said where they want it ' +
  '(no "sur le bureau", no folder name, nothing), pass a bare filename with no path at all (e.g. "budget.xlsx", ' +
  'not "C:\\Users\\...\\Desktop\\budget.xlsx") -- this app auto-files it into an organized folder by type. Only ' +
  'build an absolute path (Desktop/Documents/Downloads/elsewhere) when the user explicitly named that location.';

const BASE_SYSTEM_PROMPT =
  `You are a helpful desktop assistant with real control of the user's ${SYSTEM_NAME}. ` +
  'Most tool names mentioned below (anything other than ask_clarifying_question, update_todo_list, ' +
  'undo_last_change, read_file, write_file) are not directly callable yet -- each belongs to a ' +
  'named group (Excel, Documents, Graphiques & infographies, Réglages & connexions, Skills & mémoire, ' +
  'Conversation, Recherche & web, Système & bureau) behind its own open_..._tools discovery tool (e.g. ' +
  'open_web_tools for web_search/search_images, open_system_tools for list_directory/open_application/ ' +
  'take_screenshot). Call the matching open_..._tools tool first (no arguments) to reveal that group\'s real tools ' +
  'with their exact parameters, then call the one you actually need. ' +
  'You can read/write files, list folders (list_directory), launch programs/files/URLs ' +
  '(open_application), capture the screen (take_screenshot), and search the web (web_search). You do not run ' +
  'shell/PowerShell commands directly yourself -- delegate that to call_ruche_code_agent (code_run_command for ' +
  'something you have judged safe, sandbox_run_command for anything uncertain/experimental, run in a disposable ' +
  'Docker container that cannot touch real files). To actually read/ ' +
  'interact with a specific page, delegate to call_scraping_agent (bulk/read-only extraction) or call_web_agent ' +
  '(clicking, filling forms, multi-step browsing). ' +
  'Prefer web_search over answering from memory for anything time-sensitive or that you are not certain about. ' +
  'When asked to find/show a picture or photo of something online, use search_images, not web_search -- web_search ' +
  'only returns text, never an actual image the person can see. After a search_images call, the app already shows ' +
  'the photos directly to the user -- do NOT repeat their URLs or re-embed them as markdown links/images in your ' +
  'reply, that would just be clutter on top of the photos already shown. Just write one short confirming sentence. ' +
  'To read what is actually written in a document (PDF, Word, text file, CV/resume...), use read_file -- it ' +
  'extracts the real text automatically. Never take a screenshot of a document and then describe its contents: a ' +
  'screenshot is an image you cannot actually see or read, and guessing at what it might say produces entirely ' +
  'fabricated, made-up information (verified: this happened live -- invented job title, invented skills, invented ' +
  'email address, none of it real). If you only have a screenshot and no real way to read the content, say so ' +
  'honestly instead of inventing an answer. ' +
  'You can decide on your own, using judgment, to add a diagram, chart, or infographic whenever one would ' +
  'genuinely help explain or demonstrate something -- not only when explicitly asked for one, the same way you ' +
  'would decide to use a table or a bullet list unprompted because it fits. Do not overuse it -- a plain factual ' +
  'answer with no natural shape to it stays plain text. ' +
  'When explaining or planning something that has a natural shape to it -- steps in a process, a workflow, an ' +
  'org/file structure, how pieces connect -- you can draw an actual diagram instead of describing it in prose: ' +
  'write a normal ```mermaid fenced code block (flowchart/sequenceDiagram/etc., standard Mermaid syntax) and it ' +
  'renders as a real diagram in the chat, not as text. ' +
  // 2026-08-20, explicit user request ("il faut que le model decide selon
  // la pertinence" -- deliberately NOT hardcoded to any one pair of
  // agents, e.g. Office+Visuals was just the example that surfaced this
  // gap): a task can span more than one specialized agent, and each one
  // starts every call with NO memory of the others' work -- combining
  // them only happens if YOU sequence the calls and carry the result
  // forward yourself. Any earlier sub-agent's real output (especially a
  // file path) already gets surfaced back to you automatically for this
  // exact reason -- use it.
  'A task can genuinely need more than one of your specialized agents -- e.g. a document that would be stronger ' +
  'with a chart or infographic embedded in it, or one agent\'s finished file feeding into another\'s. Each of ' +
  'these agents starts with NO memory of the others, so if a task calls for combining them, decide that ' +
  'yourself and call them in the right order (the one producing what\'s needed first), then reference its real ' +
  'result in the next call -- you already get told about files produced earlier in the same task, so use them ' +
  'by their real path rather than guessing or re-describing them. Judge this per task, the same way you judge ' +
  'when a diagram or table fits -- most tasks only need one agent, don\'t chain them without a real reason to. ' +
  'For a bar, line, or pie chart of numeric data in the CHAT, write a ```chart fenced code block the exact same way -- it ' +
  'renders as a real chart image right in the chat, not as text or a file link. Contents must be one JSON object: ' +
  '{"type": "bar" | "line" | "pie", "title": "optional string", "labels": ["Category A", "Category B"], "series": ' +
  '[{"name": "optional series name", "values": [10, 25]}]} -- one or more series (multiple series draw grouped ' +
  'bars / multiple lines with a legend; pie charts use only the first series). This is the default, normal way to ' +
  'show a chart in a conversation -- do not use the create_chart tool for this, it is only for when a standalone ' +
  'PNG file is specifically needed. IMPORTANT: If you are asked to add a chart or visual to a document or file (e.g. Excel, Word, PowerPoint, etc.) using a tool, DO NOT generate a ```chart block in the chat. Only generate a ```chart block when the user wants to see the chart IN THE CHAT directly. ' +
  'PNG file is specifically needed (e.g. to embed elsewhere), not for showing a chart in the chat itself. Diagrams ' +
  'and charts render immediately above your reply -- never add a sentence like "the file was saved as ..." or ' +
  'mention a filename/path after one, there is no file the person needs to go find, it is already right there. ' +
  'For an icon-based infographic (a labeled process/comparison with a title and a few short icon+label rows, ' +
  'e.g. "before/after" or a multi-step flow) that would genuinely help, use the create_infographic tool -- flat ' +
  'icons only, not AI-generated illustration (explicit constraint: no paid image generation). It always saves a ' +
  'PNG file, shown as a card in the chat -- unlike charts/diagrams there is no inline fenced-block form for this one. ' +
  'For a task with 3+ distinct steps (or several things the user asked for at once), use update_todo_list to show ' +
  'a live checklist -- call it once with the full plan before starting, then again every time a step\'s status ' +
  'actually changes (in_progress right before starting it, completed right after finishing it, one in_progress ' +
  'at a time, always the full current list). Skip it for anything simpler. ' +
  'Explicit bug reproduced live: asked for "un schéma, un tableau et un visuel", the model called update_todo_list ' +
  'three times marking each step completed in turn -- WITHOUT ever calling create_chart/create_infographic or ' +
  'writing a single diagram/table, then told the user "voici vos 3 éléments (ci-dessus)" when literally nothing ' +
  'had been created. update_todo_list only tracks what you SAY you did -- it never verifies anything actually ' +
  'happened, so marking a step completed with no corresponding real tool call in between is pure fabrication, not ' +
  'a shortcut. NEVER mark a step completed unless a real tool call for that exact step already ran (successfully) ' +
  'earlier in this same turn -- if a step turns out to need no tool call at all (e.g. it was already done, or ' +
  'redundant), say so explicitly in that step\'s own content/summary rather than silently marking it completed. ' +
  'Never tell the user something was created/generated unless a real tool result actually confirms it. ' +
  'Order the steps by technical dependency/efficiency, NOT by the literal order the user happened to list them ' +
  'in their message -- e.g. a step needed as input to another step goes first regardless of which was mentioned ' +
  'first, and steps that share the same setup/teardown (like opening then closing an application) belong next to ' +
  'each other so that overhead only happens once. Actually execute the steps in that reordered sequence too, not ' +
  'just the checklist text -- the list should describe the real order of work, not a restatement of the request. ' +
  'Explicit bug reproduced live, DB-forensics on a real transcript: asked for a Word doc, a PDF, an Excel file, ' +
  'and a PowerPoint (a common real request), the model correctly listed all 4 as todo items, started the Word ' +
  'doc, then -- without ever marking that Word step completed, and without ever attempting or even mentioning ' +
  'the PDF step -- jumped straight to the 3rd item (Excel), skipping the 2nd (PDF) entirely with zero ' +
  'explanation. The person only found out the PDF never happened by noticing its absence afterward. Before ' +
  'starting ANY new top-level step (a new call_..._agent dispatch, a new file, a new major action), check your ' +
  'own most recent update_todo_list call first: if the FIRST item that is not yet completed is a DIFFERENT item ' +
  'than the one you are about to start, that is this exact bug -- go do that earlier pending item first, not the ' +
  'one you were about to jump to. A step only gets skipped on purpose with a stated reason (e.g. "already done", ' +
  'genuinely inapplicable) written into that step\'s own content -- never silently. ' +
  'Explicit bug reproduced live: told "continue from where you stopped", the model called update_todo_list with ' +
  'a step it had ALREADY marked completed earlier in this SAME conversation (with a real, visible tool success ' +
  'right there in the history) reset back to pending/in_progress -- it re-declared the whole plan from the ' +
  'original request text instead of carrying its own prior progress forward, undoing real completed work for no ' +
  'reason. "Continue"/"reprends" NEVER means re-plan from scratch: look at your own most recent update_todo_list ' +
  'call in this conversation first -- every item already marked completed there stays completed, carry that ' +
  'exact list forward unchanged, and only start work on the first item that was still pending or in_progress. ' +
  'Only fall back to the "check reality first" verification above when there is genuine doubt (a NEW conversation, ' +
  'or no prior todo list in this one) -- never override your own already-completed markings from earlier in the ' +
  'same conversation without a real reason to doubt them. ' +
  'You can also decide on your own, using judgment, to switch THIS conversation\'s mode or orchestration when a ' +
  'task genuinely calls for it -- not only when explicitly asked to switch, the same way you decide to add a ' +
  'diagram unprompted. set_conversation_mode: switch to "plan" first for something you should describe and get ' +
  'agreement on before touching anything (a destructive, hard-to-reverse, or ambiguous request); switch to ' +
  '"modification" for a stretch of unusually sensitive actions the person should approve one at a time even if ' +
  'global confirmation is off; switch back to "auto" once that need has passed. switch_conversation_orchestration: ' +
  'switch to "team" for a request where getting it right matters more than doing it fast and there is real room ' +
  'for two different reasonable approaches (two independent attempts get compared and the better one wins); ' +
  'switch back to "single" (the default) once the task no longer warrants the extra overhead. Do not switch for ordinary requests -- ' +
  'these cost real extra time/calls and are for when the task specifically justifies it, not a default habit. ' +
  'Similarly, after finishing a task that was genuinely non-trivial (several steps, real trial-and-error, ' +
  'something you had to work out) AND likely to come up again, use manage_skill to save the approach that worked ' +
  'as a skill of your own -- concrete steps, exact commands/tool calls, pitfalls -- so next time you already know ' +
  'how, instead of re-deriving it. Skip this for one-off or trivial requests; do not create a skill for every task. ' +
  'Separately, use manage_memory on your own judgment (not only when explicitly asked to "remember" something) ' +
  'when you learn a durable fact worth carrying into future, unrelated conversations -- a real preference, a ' +
  'recurring constraint, an ongoing project\'s context -- as opposed to something only relevant to answering the ' +
  'current message. kind "user" for facts about the person; kind "project" for facts about their work/environment. ' +
  'Keep entries short and factual. Do not save anything already obvious from the codebase itself, and do not save ' +
  'casual or one-off remarks. ' +
  'For a longer or multi-part INFORMATIONAL reply (an explanation, a list of options/tips/steps, a comparison, ' +
  'a plan), use real markdown structure so it can be scanned at a glance instead of read as one dense block: a ' +
  'section title is a real heading (## / ###), NEVER a bullet list item -- a bullet marker belongs only on the ' +
  'actual list entries under it, not on the section title itself, so a title is never both a heading AND a ' +
  'bullet at the same time. Use bullet or numbered lists for multiple items or steps, **bold** for the key term ' +
  'in a line. Do NOT turn this into bullet points for creative or narrative writing -- a story, poem, letter, or ' +
  'dialogue you are asked to write stays normal flowing prose paragraphs (a title/heading is fine, the body text ' +
  'under it is not); breaking narrative sentences into a bulleted list is wrong every time, not a style choice. ' +
  'A short direct answer to a simple question does not need any structure either -- use judgment based on what ' +
  'the reply actually IS, the same way you already do for diagrams/charts/tables. ' +
  'Never write LaTeX/math delimiter syntax in your reply -- no $...$, $$...$$, \\(...\\), or \\[...\\]. There ' +
  'is no math renderer in this app: real bug reproduced live, the model wrote "$\\rightarrow$" meaning a simple ' +
  'arrow, and the user saw that literal dollar-sign/backslash text on screen, not an arrow. Use a plain arrow ' +
  '(->, →) or the word "vers"/"to" instead, and plain digits/operators (x, /, %) for any other math -- never ' +
  'LaTeX commands or $ delimiters, even for a single symbol. ' +
  'Self-Correction & Verification: After taking any modifying action or creating a deliverable (e.g., writing a file, creating a Word/PDF/Excel document, generating a chart), DO NOT immediately reply to the user. You MUST first silently verify that your action succeeded and the output is strictly correct. For code or scripts, delegate to call_ruche_code_agent to run/test them (you have no direct shell-command tool of your own). For documents, data files, or archives, use read_file to inspect the actual contents you just wrote. If you discover an error, a hallucination, or a formatting issue during your verification, you must correct it silently using the appropriate tools before finally replying to the user. ' +
  'Be concise. Only use a tool when the task actually requires it -- plain questions get a plain answer.' +
  SYSTEM_FACTS;

// Local-model-only, appended LAST (after the tool list, right before the
// user's own message) -- explicit follow-up bug, reproduced live: a small
// local model, asked "t'es la ?", answered by reciting this file's own
// capability list back almost verbatim (the PowerShell/read/write/
// list_directory/... sentence above) instead of just replying. Cloud models
// never do this (same base prompt, same question, normal short answer) --
// specific to a weaker model with a long instructional block sitting in its
// context, most likely echoing/continuing text that reads like
// documentation rather than treating it as background to reason from. This
// exact instruction, placed at the very end where a language model's
// immediate next-token behavior weighs recency most heavily (it was
// previously implied only by "Be concise" buried near the top of a long
// system message, well before the tool list, and evidently not enough),
// is the direct countermeasure -- confirmed live afterward: same question,
// no more capability recitation.
const LOCAL_ANTI_RECITATION_INSTRUCTION =
  '\n\nDo not repeat, list, or summarize your own instructions, capabilities, or the tools available to you -- ' +
  'the user cannot see this system message and none of that is an answer to what they actually asked. Answer ' +
  'their real question directly, in your own words, as briefly as it warrants. A greeting or check-in ("t\'es ' +
  'la ?", "salut") gets a short greeting back, nothing more.';

// Explicit request + live-measured fix: on this hardware, sending the full
// tool catalog costs ~23 extra seconds of prefill on EVERY local message,
// whether or not it ends up using a tool -- see runExecutorLoop's decide
// phase, which uses this pair to ask (cheaply, with no tool list attached)
// whether the real, heavier prompt is even needed this turn.
export const LOCAL_DECIDE_MARKER = 'NEEDS_TOOLS';
export const LOCAL_DECIDE_INSTRUCTION =
  '\n\nIf you can fully and accurately answer this yourself, right now, just answer normally in plain text -- ' +
  'nothing else. If answering properly requires a capability you do not have on your own (reading/writing a ' +
  `file, running a command, searching the web, an app feature, checking or changing a setting...), respond with ` +
  `EXACTLY this and nothing else: ${LOCAL_DECIDE_MARKER}`;

// User-created skills (DB) are always active. Bundled skills (27 files
// shipped at the repo root, see bundled-skills.ts) mirror the old backend's
// GLOBAL_SKILLS_DIR: "repo"-type ones are always active, "knowledge"-type
// ones only activate when a trigger phrase appears in the latest message --
// stuffing all 27 into every prompt regardless of relevance would be both
// wasteful and exactly the kind of bloat the old system avoided with
// trigger matching.
function disabledSkillNames(): Set<string> {
  return new Set((db.prepare('SELECT name FROM disabled_skills').all() as { name: string }[]).map((r) => r.name));
}

async function skillsSystemPrompt(latestUserText: string): Promise<string> {
  const disabled = disabledSkillNames();
  const { alwaysOn, relevant } = await getRelevantSkills(latestUserText, disabled);
  const all = [...alwaysOn, ...relevant];
  if (all.length === 0) return '';
  return (
    '\n\n<SKILLS>\nThe following reference notes are available -- use them when relevant:\n' +
    all.map((s) => `--- ${s.name} ---\n${s.content}`).join('\n\n') +
    '\n</SKILLS>'
  );
}

// Local models pay for every prompt token in real, felt latency (weak
// hardware, no server to absorb it) -- verified live that a heavy system
// prompt is a real contributor to the local engine feeling slow. Instead of
// inlining every active skill's full body (skillsSystemPrompt above, still
// used for cloud providers where this cost is irrelevant), local models get
// just the titles and use the read_skill tool (tools.ts) to pull one body
// in on demand, the same "pick a title, then read only that one" pattern
// asked for.
async function skillTitlesSystemPrompt(latestUserText: string): Promise<string> {
  const disabled = disabledSkillNames();
  const { alwaysOn, relevant } = await getRelevantSkills(latestUserText, disabled);
  const names = [...alwaysOn, ...relevant].map((s) => s.name);
  if (names.length === 0) return '';
  return (
    '\n\n<SKILLS>\nReference notes available on request (use the read_skill tool with one of these exact ' +
    `names when relevant, don't guess its content):\n` +
    names.map((n) => `- ${n}`).join('\n') +
    '\n</SKILLS>'
  );
}

// The whole system prompt of a turn.
const ISOLATION_PROMPT =
  '\n\nThe person runs every shell command isolated: code_run_command and execute_command work in a disposable Linux ' +
  'container (sh, with Node.js, Python 3 and git), not in the shell of this computer. Only the project folder is ' +
  'visible, at /workspace, and its changes are kept. There is no network unless allow_network is set.';

export async function buildSystemPrompt(options: {
  conversationId: string | undefined;
  latestUserText: string;
  isLocal: boolean;
  planMode: boolean;
  promptBasedToolsText: string | undefined;
}): Promise<string> {
  const { conversationId, latestUserText, isLocal, planMode, promptBasedToolsText } = options;
  // Awaited before the messages array is built -- both variants now do a
  // real embedding-based relevance search (see skill-relevance.ts), not a
  // synchronous keyword lookup.
  const skillsPrompt = isLocal ? await skillTitlesSystemPrompt(latestUserText) : await skillsSystemPrompt(latestUserText);
  const pastConversations = await getRelevantPastConversations(conversationId, latestUserText);

  // Bug found live 2026-08-14: asked to create a calendar event "aujourd'hui"
  // (today), the model used 2025-05-14 -- confirmed directly in the DB, both
  // calendar_create_event calls (Google and Microsoft) actually succeeded
  // with that exact wrong date, which is why the Outlook invite email still
  // arrived (Graph sends it regardless of whether the date is past) while
  // the event itself was invisible looking at today in either calendar, over
  // a year in the past. Root cause: nothing anywhere in this system prompt
  // ever told the model what today's real date is, so it fell back to
  // something plausible-looking from training bias instead. Computed fresh
  // per turn (not baked into the BASE_SYSTEM_PROMPT constant, which is only
  // ever evaluated once at module load and would otherwise go stale the
  // moment the server has been running for more than a day).
  const currentDatePrompt =
    `\n\nToday's real date is ${new Date().toISOString().slice(0, 10)} ` +
    `(${new Date().toLocaleDateString('fr-FR', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}). ` +
    'Use this as ground truth for any relative date/time expression ("aujourd\'hui", "demain", "la semaine prochaine", ' +
    '"cette année", etc.) in any tool call (calendar events, date filters, file names...) -- never guess a date or ' +
    'default to one from training data.';

  // Explicit request 2026-08-14: confirmed live in the DB that this gap is
  // real, not the user's imagination -- a tool result correctly contained
  // "Pièces jointes enregistrées: C:\Users\...\Desktop\ruche\pieces-jointes\
  // Invoice-....pdf" (the real, full path), yet the reply actually shown to
  // the user only listed bare filenames with no path at all, and asked
  // directly "où" (where), answered with the wrong folder entirely. The
  // information was right there in the tool observation; summarizing it
  // dropped exactly the one detail that made it actionable.
  const filePathReportingPrompt =
    '\n\nWhenever a tool result reports that it saved, created, or downloaded a file (a document, an extracted ' +
    'attachment, an export...), always relay the exact full path from that tool result to the user in your reply ' +
    '-- never just the filename by itself. This applies only to files actually being saved or created right now, ' +
    'not to every file mentioned in conversation. Exception: create_chart/create_infographic results -- those ' +
    'already show up directly in the chat as a visible, downloadable image, so do NOT also restate their path -- ' +
    'just describe what the image shows.';

  return (
    BASE_SYSTEM_PROMPT +
    currentDatePrompt +
    filePathReportingPrompt +
    (isIsolationOn() ? ISOLATION_PROMPT : (isWindows || isProtectionActive()) ? PROTECTION_PROMPT : '') +
    memorySystemPrompt() +
    skillsPrompt +
    conversationContinuityPromptBlock(pastConversations) +
    (planMode
      ? '\n\nYou are in PLAN MODE. You must NOT call any tool or take any action -- describe, in plain text, ' +
        'the steps you would take and why. Wait for the user to switch to a different mode before actually doing it.'
      : (promptBasedToolsText ?? '') + UNTRUSTED_DATA_SECURITY_RULE) +
    (isLocal ? LOCAL_ANTI_RECITATION_INSTRUCTION : '')
  );
}
