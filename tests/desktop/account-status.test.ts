// Tests Desktop Account Center vault and enrollment status, and passkey error guidance.
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { accountSummary } from "../../src/desktop/account.js";
import { handleDesktopRequest } from "../../src/desktop/service.js";
import { AccountClient } from "../../src/cloud/account-client.js";
import { EncryptionError } from "../../src/cloud/crypto-helper.js";
import { documentHash } from "../../src/cloud/identity-protocol.js";
import { NativeSecurity } from "../../src/cloud/native-security.js";
import { atomicJson } from "../../src/cloud/state.js";
import { cleanupTempDir, makeTempDir } from "../helpers/temp.js";

let home: string;
beforeEach(() => {
  home = makeTempDir(); vi.stubEnv("CODE_BUTLER_HOME", home);
  atomicJson(join(home, "cloud", "account.json"), { server: "https://example.test" });
  vi.spyOn(NativeSecurity, "forServer").mockReturnValue({
    invoke: async () => ({ accountId: "account" }),
    status: async () => ({ device: null, descriptor: null, records: [], projects: {}, recoveryReady: false })
  } as unknown as NativeSecurity);
  vi.spyOn(AccountClient.prototype, "profile").mockResolvedValue({ id: "account", email: "owner@example.test", createdAt: 1, passwordSet: true, passkeyCount: 0 });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); cleanupTempDir(home); });

it("keeps a fresh computer unverified when the vault request fails", async () => {
  vi.spyOn(AccountClient.prototype, "request").mockRejectedValue(new Error("network unavailable"));
  expect(await accountSummary()).toMatchObject({ signedIn: true, verified: false, device: "none" });
});

it("offers first-computer setup only when the server confirms no vault exists", async () => {
  vi.spyOn(AccountClient.prototype, "request").mockRejectedValue(new EncryptionError("enrollment-required"));
  expect(await accountSummary()).toMatchObject({ signedIn: true, verified: true, device: "none" });
});

it("identifies an existing vault as requiring enrollment on a fresh computer", async () => {
  vi.spyOn(AccountClient.prototype, "request").mockResolvedValue({ descriptor: { vaultId: "existing-vault" } });
  expect(await accountSummary()).toMatchObject({ signedIn: true, verified: true, device: "not-enrolled" });
});

function enrolledVault() {
  const descriptor = { vaultId: "2c1cc57d-219d-430d-b769-787b268ab229", accountId: "account" };
  const localRecord = { record: { sequence: 3, projects: {} } };
  const newerRecord = { record: { sequence: 4, projects: {} } };
  const local = { descriptor, device: { id: "local-device" }, records: [localRecord], recoveryReady: true };
  const invoke = vi.fn(async (_operation: string, _input?: object) => ({ accountId: "account" }));
  vi.mocked(NativeSecurity.forServer).mockReturnValue({ invoke, status: async () => local } as unknown as NativeSecurity);
  const request = vi.spyOn(AccountClient.prototype, "request").mockResolvedValueOnce({ descriptor, records: [newerRecord], after: 3 });
  return { request, invoke, localRecord, newerRecord };
}

it("updates an enrolled vault incrementally before loading counts and storage", async () => {
  const { request, invoke, localRecord, newerRecord } = enrolledVault();
  request.mockResolvedValueOnce({ projectCount: 0, deviceCount: 1, usedBytes: 0, limitBytes: 100 });

  expect(await accountSummary()).toMatchObject({ signedIn: true, connection: "online", verified: true, device: "enrolled", projectCount: 0, usedBytes: 0 });
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    `/v2/vault/state?after=3&hash=${documentHash(localRecord)}`,
    "/v2/vault/summary"
  ]);
  expect(invoke).toHaveBeenCalledWith("accept", { records: [localRecord, newerRecord] });
});

it("keeps a verified device connected when project and storage totals time out", async () => {
  const { request } = enrolledVault();
  request.mockRejectedValueOnce(new Error("Cloud request timed out"));

  const result = await accountSummary();
  expect(result).toMatchObject({ signedIn: true, connection: "online", verified: true, device: "enrolled" });
  expect(result).not.toHaveProperty("projectCount");
  expect(result).not.toHaveProperty("usedBytes");
});

it("looks up the restore method when a previously enrolled device is revoked", async () => {
  const { request, invoke } = enrolledVault();
  invoke.mockImplementation(async operation => {
    if (operation === "accept") throw new EncryptionError("revoked");
    return { accountId: "account" };
  });
  request.mockResolvedValueOnce({ recoveryKit: { version: 1, ciphertext: "encrypted-backup" } });

  expect(await accountSummary()).toMatchObject({ connection: "online", verified: true, device: "revoked", cloudRecovery: true });
  expect(request).toHaveBeenLastCalledWith("/v2/vault/recovery-kit", "GET", undefined, false);
});

it.each([
  { failure: "authentication required", status: 401, body: '{"state":"authentication-required"}',
    code: "invalid-request", guidance: /log back in with your password, then try Add passkey again/ },
  { failure: "authentication required for removal", status: 401, body: '{"state":"authentication-required"}', remove: true,
    code: "invalid-request", guidance: /log back in with your password, then try removing the passkey again/ },
  { failure: "server rate limit", status: 429, body: '{"state":"authentication-required"}',
    code: "busy", guidance: /Wait a few minutes, then try Add passkey again/ },
  { failure: "proxy rate limit", status: 429, body: "Too Many Requests",
    code: "busy", guidance: /Wait a few minutes, then try Add passkey again/ }
])("shows recovery guidance for a passkey request failure: $failure", async ({ status, body, code, guidance, remove }) => {
  const tokens = { accessToken: "test-access-token", refreshToken: "test-refresh-token", accessExpiresAt: Date.now() + 60_000, accountId: "account" };
  const nativeResponses = { capabilities: { sessionWrites: 1 }, "session-read": { tokens }, "tokens-read": tokens };
  vi.mocked(NativeSecurity.forServer).mockReturnValue({
    invoke: async (action: keyof typeof nativeResponses) => nativeResponses[action]
  } as unknown as NativeSecurity);
  const fetch = vi.fn(async () => new Response(body, { status }));
  vi.stubGlobal("fetch", fetch);

  const id = "test-passkey-credential";
  const request = remove
    ? { version: 1, action: "account.passkey.remove", id }
    : { version: 1, action: "account.passkey.start", kind: "add", server: "https://example.test",
      redirectUri: "http://127.0.0.1:12345/auth/callback", label: "This device" };
  await expect(handleDesktopRequest(request)).rejects.toMatchObject({ code, message: expect.stringMatching(guidance) });
  const path = remove ? `/v2/auth/passkeys/${id}` : "/v2/auth/passkey/start";
  expect(fetch).toHaveBeenCalledWith(`https://example.test${path}`, expect.objectContaining({ method: remove ? "DELETE" : "POST" }));
});
