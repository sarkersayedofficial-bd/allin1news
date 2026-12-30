// Client for the internal endpoints of the AllIn1News API Worker. Inside GitHub
// Actions it signs in with the job's own short-lived OIDC token (the workflow
// needs `id-token: write`), so no password or API token is stored anywhere.

const BASE = (process.env.API_URL || "https://allin1news-api.sarkersayed-official.workers.dev").replace(/\/$/, "");

let token = "";
let tokenAt = 0;

async function authToken() {
  if (process.env.API_TOKEN) return process.env.API_TOKEN; // local tests only
  if (token && Date.now() - tokenAt < 4 * 60000) return token;
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  if (!url) throw new Error("No OIDC token available: run inside GitHub Actions with `id-token: write`.");
  const res = await fetch(`${url}&audience=allin1news-api`, {
    headers: { authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`OIDC token request failed: HTTP ${res.status}`);
  token = (await res.json()).value;
  tokenAt = Date.now();
  return token;
}

// Every internal write is idempotent, so a failed request is simply sent again.
export async function api(path, body) {
  let last;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise(done => setTimeout(done, 2000 * 2 ** attempt));
    try {
      const res = await fetch(`${BASE}/api/internal/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${await authToken()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60000)
      });
      if (res.ok) return await res.json();
      last = new Error(`${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (error) {
      last = new Error(`${path}: ${error.message}`);
    }
  }
  throw last;
}
