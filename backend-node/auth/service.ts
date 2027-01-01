import { OAuth2Client } from 'google-auth-library';
import * as msal from '@azure/msal-node';
import { getSecretsEnv, saveSecret } from '../secrets/service';

const PORT = process.env.PORT || 3010;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const GOOGLE_REDIRECT_URI = `${BASE_URL}/api/auth/google/callback`;
const MICROSOFT_REDIRECT_URI = `${BASE_URL}/api/auth/microsoft/callback`;

export function getGoogleOAuthClient() {
  const env = getSecretsEnv();
  const clientId = process.env.GOOGLE_CLIENT_ID || env.GOOGLE_CLIENT_ID || 'VOTRE_CLIENT_ID_GOOGLE_ICI';
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || env.GOOGLE_CLIENT_SECRET || 'VOTRE_CLIENT_SECRET_GOOGLE_ICI';
  return new OAuth2Client(clientId, clientSecret, GOOGLE_REDIRECT_URI);
}

export function generateGoogleAuthUrl(state: string): string {
  return getGoogleOAuthClient().generateAuthUrl({
    access_type: 'offline',
    scope: [
      'https://mail.google.com/',
      'https://www.googleapis.com/auth/calendar.events',
      // Explicit request 2026-08-14: dedicated, minimal-privilege scope for
      // cross-calendar availability lookups (freeBusy.query) -- narrower
      // than the full 'calendar'/'calendar.readonly' scopes, which would
      // also expose event titles/details of every calendar queried, not
      // just busy/free time ranges.
      'https://www.googleapis.com/auth/calendar.freebusy',
      'https://www.googleapis.com/auth/userinfo.email'
    ],
    prompt: 'consent',
    state
  });
}

export async function handleGoogleCallback(code: string): Promise<void> {
  const oauth2Client = getGoogleOAuthClient();
  const { tokens } = await oauth2Client.getToken(code);
  if (tokens.access_token) saveSecret('GOOGLE_OAUTH_TOKEN', tokens.access_token, 'Jeton accès OAuth2 Google');
  if (tokens.refresh_token) saveSecret('GOOGLE_REFRESH_TOKEN', tokens.refresh_token, 'Jeton rafraîchissement Google');

  oauth2Client.setCredentials(tokens);
  const userInfo = await oauth2Client.request<{ email?: string }>({ url: 'https://www.googleapis.com/oauth2/v2/userinfo' });
  if (userInfo.data.email) saveSecret('GOOGLE_EMAIL_USER', userInfo.data.email, 'Adresse email configurée (Auto-SSO Google)');
}

// Bug found live 2026-08-14: Google's IMAP read path (emailing/tools.ts)
// used the stored GOOGLE_OAUTH_TOKEN directly with no refresh at all --
// the exact same gap Microsoft had before ensureValidMicrosoftAccessToken
// (only Google's SMTP *send* path was ever protected, via nodemailer's own
// built-in OAuth2 refresh). This closes it, and also backs the new Calendar
// REST calls below (Calendar isn't covered by nodemailer's refresh either,
// same reasoning). Simpler than the Microsoft version: google-auth-library's
// OAuth2Client.getAccessToken() already caches and refreshes internally
// when given a refresh_token, no manual expiry bookkeeping needed here.
export async function ensureValidGoogleAccessToken(): Promise<string> {
  const env = getSecretsEnv();
  if (!env.GOOGLE_REFRESH_TOKEN) {
    if (env.GOOGLE_OAUTH_TOKEN) return env.GOOGLE_OAUTH_TOKEN;
    throw new Error('[OAUTH_REQUIRED] Vous n\'êtes pas connecté à google. Appelez l\'outil \'authenticate_provider\' avec l\'argument provider="google" pour lancer l\'ouverture native.');
  }
  const oauth2Client = getGoogleOAuthClient();
  oauth2Client.setCredentials({ refresh_token: env.GOOGLE_REFRESH_TOKEN });
  try {
    const { token } = await oauth2Client.getAccessToken();
    if (!token) throw new Error('no access_token from Google refresh');
    saveSecret('GOOGLE_OAUTH_TOKEN', token, 'Jeton accès OAuth2 Google');
    return token;
  } catch (e) {
    throw new Error(`[OAUTH_REQUIRED] La reconnexion automatique à Google a échoué (${e instanceof Error ? e.message : String(e)}). Appelez l'outil 'authenticate_provider' avec l'argument provider="google" pour vous reconnecter.`);
  }
}

// --- MICROSOFT (Azure AD) ---

const MICROSOFT_SCOPES = [
  "https://outlook.office.com/SMTP.Send",
  "https://outlook.office.com/IMAP.AccessAsUser.All",
  "offline_access",
  "openid",
  "profile",
  "email"
];
// Mail reading moved off IMAP entirely (2026-08-14) -- confirmed live that
// "User is authenticated but not connected" is a long-standing, unresolved
// Microsoft/Exchange server-side IMAP bug (reported since 2014, still
// occurring), not a scope/permission problem: a direct check of the actual
// granted scope showed IMAP.AccessAsUser.All WAS present, and a raw IMAP
// protocol dialogue (bypassing ImapFlow entirely) failed at AUTHENTICATE
// the exact same way on a brand-new connection. Reading now goes through
// Microsoft Graph instead (graph.microsoft.com/v1.0/me/messages) -- a
// completely separate system from the legacy IMAP4 service, gated purely by
// OAuth scope consent, not the account's IMAP toggle at all, so it sidesteps
// the bug rather than working around it.
const MICROSOFT_GRAPH_SCOPES = [
  "https://graph.microsoft.com/Mail.Read",
  // Real calendar event creation + cross-calendar availability lookup
  // (findMeetingTimes/getSchedule), explicit request 2026-08-14 -- both are
  // Graph-only APIs, same resource as Mail.Read, so this reuses the exact
  // same token-minting path (ensureValidMicrosoftGraphAccessToken) rather
  // than needing a third, separate token.
  "https://graph.microsoft.com/Calendars.ReadWrite",
  "offline_access"
];
const MICROSOFT_TOKEN_ENDPOINT = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';

export function getMsalConfig() {
  const env = getSecretsEnv();
  const clientId = process.env.MICROSOFT_CLIENT_ID || env.MICROSOFT_CLIENT_ID || 'VOTRE_CLIENT_ID_MICROSOFT_ICI';
  return {
    auth: {
      clientId,
      authority: "https://login.microsoftonline.com/common",
      clientSecret: process.env.MICROSOFT_CLIENT_SECRET || env.MICROSOFT_CLIENT_SECRET || ""
    }
  };
}

export async function generateMicrosoftAuthUrl(state: string): Promise<string> {
  const pca = new msal.ConfidentialClientApplication(getMsalConfig());
  return pca.getAuthCodeUrl({
    // The AUTHORIZE step (unlike a single token request) can ask for scopes
    // spanning multiple resources at once -- this is what puts Graph's
    // Mail.Read on the SAME one-time consent screen as the outlook.office.com
    // scopes, so the user only ever has to click through this once. The
    // actual token exchanges stay resource-scoped (see handleMicrosoftCallback
    // and ensureValidMicrosoftGraphAccessToken below), since a single access
    // token can still only be valid for one resource at a time.
    scopes: [...MICROSOFT_SCOPES, ...MICROSOFT_GRAPH_SCOPES],
    redirectUri: MICROSOFT_REDIRECT_URI,
    prompt: "select_account",
    state
  });
}

function microsoftClientCreds(): { clientId: string; clientSecret: string } {
  const env = getSecretsEnv();
  return {
    clientId: process.env.MICROSOFT_CLIENT_ID || env.MICROSOFT_CLIENT_ID || '',
    clientSecret: process.env.MICROSOFT_CLIENT_SECRET || env.MICROSOFT_CLIENT_SECRET || ''
  };
}

// Bypasses MSAL for the token exchange itself. Confirmed 2026-08-14 (checked
// against Microsoft's own docs/support threads): MSAL Node's
// acquireTokenByCode manages tokens through its own internal cache and never
// hands back a raw, independently-storable refresh_token, unlike
// google-auth-library's OAuth2Client (see handleGoogleCallback above) -- this is a
// widely reported MSAL Node limitation, not a mistake in how it was called
// here. The raw v2.0 token endpoint (plain OAuth2, no MSAL involved) returns
// a genuine refresh_token in its JSON response as long as offline_access is
// requested, same shape as Google's -- so this reuses the exact same "store
// the string, refresh with it later" pattern already proven for Google,
// instead of wiring up MSAL's cache-plugin machinery.
async function postMicrosoftToken(params: Record<string, string>): Promise<{
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  id_token?: string;
  error?: string;
  error_description?: string;
}> {
  const res = await fetch(MICROSOFT_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString()
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(`Microsoft token request failed: ${data.error_description || data.error || res.statusText}`);
  }
  return data;
}

// Reads the preferred_username/email claim straight out of the id_token's
// payload -- no signature verification needed, this token just came
// directly from Microsoft's own token endpoint over TLS in the same
// request, not from an untrusted third party.
function extractEmailFromIdToken(idToken?: string): string | null {
  if (!idToken) return null;
  try {
    const payload = idToken.split('.')[1];
    const json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'));
    return json.preferred_username || json.email || json.upn || null;
  } catch {
    return null;
  }
}

function saveMicrosoftTokens(tokens: { access_token?: string; refresh_token?: string; expires_in?: number }, email?: string | null): void {
  if (tokens.access_token) saveSecret('MICROSOFT_OAUTH_TOKEN', tokens.access_token, 'Jeton accès OAuth2 Microsoft');
  if (tokens.refresh_token) saveSecret('MICROSOFT_REFRESH_TOKEN', tokens.refresh_token, 'Jeton rafraîchissement Microsoft');
  if (tokens.expires_in) {
    const expiresAt = Date.now() + tokens.expires_in * 1000;
    saveSecret('MICROSOFT_TOKEN_EXPIRES_AT', String(expiresAt), 'Expiration du jeton Microsoft (epoch ms)');
  }
  if (email) saveSecret('MICROSOFT_EMAIL_USER', email, 'Adresse email configurée (Auto-SSO Microsoft)');
}

export async function handleMicrosoftCallback(code: string): Promise<void> {
  const { clientId, clientSecret } = microsoftClientCreds();
  const tokens = await postMicrosoftToken({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: MICROSOFT_REDIRECT_URI,
    scope: MICROSOFT_SCOPES.join(' ')
  });
  saveMicrosoftTokens(tokens, extractEmailFromIdToken(tokens.id_token));
}

// Called before every Outlook send/read (emailing/tools.ts) instead of
// trusting the stored access token blindly -- Microsoft access tokens are
// short-lived (~60-90 min) and, unlike Google's, nodemailer/ImapFlow have no
// built-in way to refresh them for this provider, so this app has to do it
// itself. Refreshes proactively with a 5-minute safety margin (not "only
// after it's already failed") so a send/read attempt doesn't race an
// about-to-expire token.
export async function ensureValidMicrosoftAccessToken(): Promise<string> {
  const env = getSecretsEnv();
  const accessToken = env.MICROSOFT_OAUTH_TOKEN;
  const refreshToken = env.MICROSOFT_REFRESH_TOKEN;
  const expiresAt = Number(env.MICROSOFT_TOKEN_EXPIRES_AT || 0);
  const stillFresh = accessToken && expiresAt && Date.now() < expiresAt - 5 * 60_000;
  if (stillFresh) return accessToken;

  if (!refreshToken) {
    // No refresh token on file (e.g. a token saved before this fix existed).
    // Fall back to the stored access token as-is -- if it's genuinely
    // expired the SMTP/IMAP call will fail with a real auth error, which
    // emailing/tools.ts's isAuthError catch turns into an [OAUTH_REQUIRED]
    // reconnect prompt.
    if (accessToken) return accessToken;
    throw new Error('[OAUTH_REQUIRED] Vous n\'êtes pas connecté à microsoft. Appelez l\'outil \'authenticate_provider\' avec l\'argument provider="microsoft" pour lancer l\'ouverture native.');
  }

  try {
    const { clientId, clientSecret } = microsoftClientCreds();
    const tokens = await postMicrosoftToken({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      scope: MICROSOFT_SCOPES.join(' ')
    });
    saveMicrosoftTokens(tokens, null);
    if (!tokens.access_token) throw new Error('no access_token in refresh response');
    return tokens.access_token;
  } catch (e) {
    throw new Error(`[OAUTH_REQUIRED] La reconnexion automatique à Microsoft a échoué (${e instanceof Error ? e.message : String(e)}). Appelez l'outil 'authenticate_provider' avec l'argument provider="microsoft" pour vous reconnecter.`);
  }
}

// Mints/refreshes a SEPARATE access token scoped to graph.microsoft.com --
// deliberately not reusing MICROSOFT_OAUTH_TOKEN (that one's audience is
// outlook.office.com, for SMTP; Graph would reject it outright, wrong
// resource). Same refresh_token works for both though: Microsoft's refresh
// tokens aren't scope-limited to whatever was in the token request that
// first minted them, only to what the user has actually consented to overall
// (see generateMicrosoftAuthUrl's own comment) -- so this just asks for a
// token for a different resource using the same underlying refresh_token,
// standard multi-resource pattern, no second consent needed as long as the
// user authenticated after Mail.Read was added to the authorize URL.
export async function ensureValidMicrosoftGraphAccessToken(): Promise<string> {
  const env = getSecretsEnv();
  const accessToken = env.MICROSOFT_GRAPH_ACCESS_TOKEN;
  const expiresAt = Number(env.MICROSOFT_GRAPH_TOKEN_EXPIRES_AT || 0);
  const stillFresh = accessToken && expiresAt && Date.now() < expiresAt - 5 * 60_000;
  if (stillFresh) return accessToken;

  const refreshToken = env.MICROSOFT_REFRESH_TOKEN;
  if (!refreshToken) {
    throw new Error('[OAUTH_REQUIRED] Vous n\'êtes pas connecté à microsoft. Appelez l\'outil \'authenticate_provider\' avec l\'argument provider="microsoft" pour lancer l\'ouverture native.');
  }

  try {
    const { clientId, clientSecret } = microsoftClientCreds();
    const tokens = await postMicrosoftToken({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      scope: MICROSOFT_GRAPH_SCOPES.join(' ')
    });
    if (tokens.access_token) {
      saveSecret('MICROSOFT_GRAPH_ACCESS_TOKEN', tokens.access_token, 'Jeton accès Microsoft Graph (mail + calendrier)');
    }
    if (tokens.expires_in) {
      const graphExpiresAt = Date.now() + tokens.expires_in * 1000;
      saveSecret('MICROSOFT_GRAPH_TOKEN_EXPIRES_AT', String(graphExpiresAt), 'Expiration du jeton Microsoft Graph (epoch ms)');
    }
    if (!tokens.access_token) throw new Error('no access_token in Graph refresh response');
    return tokens.access_token;
  } catch (e) {
    // Most likely cause if this specifically fails while SMTP still works:
    // the current MICROSOFT_REFRESH_TOKEN predates Mail.Read being added to
    // the authorize URL, so the user was never actually asked to consent to
    // it -- a fresh authenticate_provider("microsoft") run picks up the new
    // scope and fixes this permanently, not just for this one call.
    throw new Error(`[OAUTH_REQUIRED] L'accès Microsoft Graph (lecture des mails Outlook) a échoué (${e instanceof Error ? e.message : String(e)}) -- probablement parce que le consentement actuel ne couvre pas encore la lecture des mails. Appelez l'outil 'authenticate_provider' avec l'argument provider="microsoft" pour vous reconnecter et ré-autoriser.`);
  }
}
