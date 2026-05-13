import { Code, ConnectError } from "@connectrpc/connect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GET_USER_BY_ID_RETRY_DELAYS_MS, registerUser } from "./register";

vi.mock("next/headers", () => ({
  headers: vi.fn(),
  cookies: vi.fn(),
}));

vi.mock("@zitadel/client", () => ({
  create: vi.fn((_schema: any, data: any) => data),
}));

vi.mock("../service-url", () => ({
  getServiceConfig: vi.fn(),
}));

vi.mock("../zitadel", () => ({
  addHumanUser: vi.fn(),
  addIDPLink: vi.fn(),
  getLoginSettings: vi.fn(),
  getUserByID: vi.fn(),
  listAuthenticationMethodTypes: vi.fn(),
}));

vi.mock("./cookie", () => ({
  createSessionAndUpdateCookie: vi.fn(),
  createSessionForIdpAndUpdateCookie: vi.fn(),
}));

vi.mock("../fingerprint", () => ({
  getOrSetFingerprintId: vi.fn(() => "fp-1"),
}));

vi.mock("../verify-helper", () => ({
  checkEmailVerification: vi.fn(() => undefined),
  checkMFAFactors: vi.fn(),
}));

vi.mock("../client", () => ({
  completeFlowOrGetUrl: vi.fn(),
}));

vi.mock("next-intl/server", () => ({
  getTranslations: vi.fn(async () => (key: string) => key),
}));

describe("registerUser — getUserByID retry on projection lag", () => {
  let mockGetUserByID: any;
  let mockGetLoginSettings: any;
  let mockAddHumanUser: any;
  let mockCreateSession: any;
  let mockCompleteFlow: any;

  const humanUser = {
    userId: "user-123",
    user: {
      userId: "user-123",
      type: {
        case: "human" as const,
        value: { email: { email: "alice@example.com", isVerified: true } },
      },
    },
  };

  beforeEach(async () => {
    vi.clearAllMocks();

    const { headers } = await import("next/headers");
    const { getServiceConfig } = await import("../service-url");
    const { getLoginSettings, addHumanUser, getUserByID } = await import("../zitadel");
    const { createSessionAndUpdateCookie } = await import("./cookie");
    const { completeFlowOrGetUrl } = await import("../client");

    vi.mocked(headers).mockResolvedValue({} as any);
    vi.mocked(getServiceConfig).mockReturnValue({ serviceConfig: { baseUrl: "https://api.example.com" } } as any);

    mockGetLoginSettings = vi.mocked(getLoginSettings);
    mockAddHumanUser = vi.mocked(addHumanUser);
    mockGetUserByID = vi.mocked(getUserByID);
    mockCreateSession = vi.mocked(createSessionAndUpdateCookie);
    mockCompleteFlow = vi.mocked(completeFlowOrGetUrl);

    mockGetLoginSettings.mockResolvedValue({ allowRegister: true, allowLocalAuthentication: true });
    mockAddHumanUser.mockResolvedValue({ userId: "user-123" });
    mockCreateSession.mockResolvedValue({
      session: {
        id: "session-1",
        factors: {
          user: {
            id: "user-123",
            loginName: "alice@example.com",
            organizationId: "org-1",
          },
        },
      },
    });
    mockCompleteFlow.mockResolvedValue({ redirect: "/done" });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function notFound() {
    return new ConnectError("user not found", Code.NotFound);
  }

  function callRegister() {
    return registerUser({
      email: "alice@example.com",
      firstName: "Alice",
      lastName: "Tester",
      password: "hunter2hunter2",
      organization: "org-1",
    });
  }

  test("returns redirect when getUserByID succeeds on first attempt", async () => {
    mockGetUserByID.mockResolvedValueOnce(humanUser);

    const result = await callRegister();

    expect(result).toEqual({ redirect: "/done" });
    expect(mockGetUserByID).toHaveBeenCalledTimes(1);
  });

  test("retries on NotFound and succeeds on the second attempt", async () => {
    vi.useFakeTimers();
    mockGetUserByID.mockRejectedValueOnce(notFound()).mockResolvedValueOnce(humanUser);

    const pending = callRegister();
    await vi.advanceTimersByTimeAsync(GET_USER_BY_ID_RETRY_DELAYS_MS[0]);
    const result = await pending;

    expect(result).toEqual({ redirect: "/done" });
    expect(mockGetUserByID).toHaveBeenCalledTimes(2);
  });

  test("retries on NotFound and succeeds on the third (final) attempt", async () => {
    vi.useFakeTimers();
    mockGetUserByID
      .mockRejectedValueOnce(notFound())
      .mockRejectedValueOnce(notFound())
      .mockResolvedValueOnce(humanUser);

    const pending = callRegister();
    await vi.advanceTimersByTimeAsync(GET_USER_BY_ID_RETRY_DELAYS_MS[0]);
    await vi.advanceTimersByTimeAsync(GET_USER_BY_ID_RETRY_DELAYS_MS[1]);
    const result = await pending;

    expect(result).toEqual({ redirect: "/done" });
    expect(mockGetUserByID).toHaveBeenCalledTimes(3);
  });

  test("rethrows the final NotFound after all retries are exhausted", async () => {
    vi.useFakeTimers();
    const finalErr = notFound();
    mockGetUserByID
      .mockRejectedValueOnce(notFound())
      .mockRejectedValueOnce(notFound())
      .mockRejectedValueOnce(finalErr);

    const pending = callRegister();
    // Surface the eventual rejection synchronously to vitest so the test does not
    // hang on an unhandled rejection while we advance the timers.
    const rejection = expect(pending).rejects.toBe(finalErr);
    for (const delay of GET_USER_BY_ID_RETRY_DELAYS_MS) {
      await vi.advanceTimersByTimeAsync(delay);
    }
    await rejection;
    expect(mockGetUserByID).toHaveBeenCalledTimes(GET_USER_BY_ID_RETRY_DELAYS_MS.length + 1);
  });

  test("does not retry on non-NotFound ConnectError (e.g. Unavailable)", async () => {
    const unavailable = new ConnectError("backend down", Code.Unavailable);
    mockGetUserByID.mockRejectedValue(unavailable);

    await expect(callRegister()).rejects.toBe(unavailable);
    expect(mockGetUserByID).toHaveBeenCalledTimes(1);
  });

  test("does not retry on non-ConnectError errors", async () => {
    const boom = new Error("unexpected");
    mockGetUserByID.mockRejectedValue(boom);

    await expect(callRegister()).rejects.toBe(boom);
    expect(mockGetUserByID).toHaveBeenCalledTimes(1);
  });

  test("backoff uses documented delays in order", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(global, "setTimeout");
    mockGetUserByID.mockRejectedValueOnce(notFound()).mockRejectedValueOnce(notFound()).mockResolvedValueOnce(humanUser);

    const pending = callRegister();
    await vi.advanceTimersByTimeAsync(GET_USER_BY_ID_RETRY_DELAYS_MS[0]);
    await vi.advanceTimersByTimeAsync(GET_USER_BY_ID_RETRY_DELAYS_MS[1]);
    await pending;

    const observedDelays = setTimeoutSpy.mock.calls
      .map((call) => call[1])
      .filter((delay): delay is number => typeof delay === "number" && GET_USER_BY_ID_RETRY_DELAYS_MS.includes(delay as any));
    expect(observedDelays).toEqual([...GET_USER_BY_ID_RETRY_DELAYS_MS]);
  });
});
