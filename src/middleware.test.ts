import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// --- Scenario knobs the mock reads -----------------------------------------
// `mockUser`         — what getUser() resolves to (a refreshed session ⇒ user,
//                      or null for the logged-out path).
// `refreshedCookies` — cookies Supabase writes via setAll() during getUser(),
//                      i.e. the freshly *rotated* auth token. The whole point
//                      of the test is that these must survive onto whatever
//                      response the middleware returns — including redirects.
let mockUser: { id: string } | null = null;
// The token getUser() was asked to check, if any (the mobile app's bearer).
let getUserJwt: string | undefined;
let refreshedCookies: Array<{
  name: string;
  value: string;
  options: Record<string, unknown>;
}> = [];

vi.mock("@supabase/ssr", () => ({
  createServerClient: (
    _url: string,
    _key: string,
    opts: {
      cookies: { setAll: (c: typeof refreshedCookies) => void };
    },
  ) => ({
    auth: {
      // Mirrors real auth-js: an expired access token is transparently
      // refreshed inside getUser(), which rotates the refresh token and
      // pushes the new cookies through setAll() before resolving.
      getUser: async (jwt?: string) => {
        getUserJwt = jwt;
        if (refreshedCookies.length) opts.cookies.setAll(refreshedCookies);
        return { data: { user: mockUser } };
      },
    },
  }),
}));

// Imported after the mock is registered.
const { middleware } = await import("./middleware");

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
  mockUser = null;
  refreshedCookies = [];
  getUserJwt = undefined;
});

afterEach(() => vi.clearAllMocks());

const ROTATED = {
  name: "sb-test-auth-token",
  value: "rotated-refresh-token",
  options: { path: "/", httpOnly: true },
};

describe("middleware — refreshed auth cookies survive redirects", () => {
  it("carries the rotated token when redirecting a signed-in user off /login", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await middleware(
      new NextRequest("https://app.test/login"),
    );

    // Redirect to /inbox…
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/inbox");
    // …and the rotated cookie MUST ride along, otherwise the browser keeps
    // replaying the now-consumed refresh token and the session wedges until
    // the user manually clears cookies.
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("carries the rotated token when redirecting an unauth user to /login", async () => {
    mockUser = null;
    // Even on the logged-out path getUser() may emit cookie writes (e.g.
    // clearing a dead session); those must not be dropped on the redirect.
    refreshedCookies = [{ ...ROTATED, value: "cleared" }];

    const res = await middleware(
      new NextRequest("https://app.test/dashboard"),
    );

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
    expect(res.cookies.get(ROTATED.name)?.value).toBe("cleared");
  });

  it("redirects a signed-in user with an invite token to /join/<token>", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await middleware(
      new NextRequest("https://app.test/login?invite=abc123"),
    );

    expect(res.headers.get("location")).toContain("/join/abc123");
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("passes through (no redirect) for a signed-in user on a protected page", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await middleware(
      new NextRequest("https://app.test/dashboard"),
    );

    // No redirect — the normal NextResponse.next() already carries cookies.
    expect(res.headers.get("location")).toBeNull();
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });
});

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJl";

describe("middleware — mobile app CORS", () => {
  it.each(["capacitor://localhost", "https://localhost", "http://localhost"])(
    "answers the preflight from %s without asking Supabase",
    async (origin) => {
      const res = await middleware(
        new NextRequest("https://app.test/api/inbox/conversations", {
          method: "OPTIONS",
          headers: { origin },
        }),
      );
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
      expect(res.headers.get("access-control-allow-headers")).toContain(
        "Authorization",
      );
      expect(res.headers.get("access-control-allow-credentials")).toBeNull();
      expect(getUserJwt).toBeUndefined();
    },
  );

  it("adds CORS headers to the app's API responses", async () => {
    mockUser = { id: "user-1" };
    const res = await middleware(
      new NextRequest("https://app.test/api/whatsapp/templates", {
        headers: { origin: "capacitor://localhost", authorization: `Bearer ${JWT}` },
      }),
    );
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "capacitor://localhost",
    );
  });

  it("adds them to a 401 too, so the app can read it", async () => {
    const res = await middleware(
      new NextRequest("https://app.test/api/whatsapp/templates", {
        headers: { origin: "capacitor://localhost" },
      }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "capacitor://localhost",
    );
  });

  it.each([
    ["another site", "https://evil.example", "/api/inbox/conversations"],
    ["the webhook", "https://localhost", "/api/whatsapp/webhook"],
    ["a cron route", "https://localhost", "/api/broadcasts/cron"],
    ["a page", "https://localhost", "/inbox"],
  ])("leaves %s without CORS headers", async (_label, origin, path) => {
    mockUser = { id: "user-1" };
    const res = await middleware(
      new NextRequest(`https://app.test${path}`, { headers: { origin } }),
    );
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("doesn't answer another site's preflight", async () => {
    const res = await middleware(
      new NextRequest("https://app.test/api/inbox/conversations", {
        method: "OPTIONS",
        headers: { origin: "https://evil.example" },
      }),
    );
    expect(res.status).not.toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("middleware — bearer token from the mobile app", () => {
  it("checks the token with Supabase on API routes", async () => {
    mockUser = { id: "user-1" };
    const res = await middleware(
      new NextRequest("https://app.test/api/whatsapp/templates", {
        headers: { authorization: `Bearer ${JWT}` },
      }),
    );
    expect(getUserJwt).toBe(JWT);
    expect(res.status).not.toBe(401);
  });

  it("rejects the API call when Supabase doesn't accept the token", async () => {
    mockUser = null;
    const res = await middleware(
      new NextRequest("https://app.test/api/whatsapp/templates", {
        headers: { authorization: `Bearer ${JWT}` },
      }),
    );
    expect(getUserJwt).toBe(JWT);
    expect(res.status).toBe(401);
  });

  it("ignores public-API keys, which aren't Supabase tokens", async () => {
    await middleware(
      new NextRequest("https://app.test/api/v1/contacts", {
        headers: { authorization: "Bearer wacrm_live_abc123" },
      }),
    );
    expect(getUserJwt).toBeUndefined();
  });

  it("ignores the token on pages", async () => {
    await middleware(
      new NextRequest("https://app.test/inbox", {
        headers: { authorization: `Bearer ${JWT}` },
      }),
    );
    expect(getUserJwt).toBeUndefined();
  });
});
