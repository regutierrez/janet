import { describe, expect, it } from "vitest";
import { BlockedAddressError, checkAddress, guardedFetch, isPrivateHost } from "../src/guarded-fetch.ts";

describe("isPrivateHost", () => {
  it.each([
    "localhost",
    "LOCALHOST.",
    "app.localhost",
    "printer.local",
    "metadata.google.internal",
    "intranet",
    "127.0.0.1",
    "127.8.9.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.10",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "[::1]",
    "[::]",
    "[fd00::1]",
    "[fe80::1]",
    "[::ffff:10.0.0.1]",
    "[::ffff:7f00:1]",
  ])("treats %s as private", (host) => {
    expect(isPrivateHost(host)).toBe(true);
  });

  it.each(["example.com", "mcp.linear.app", "8.8.8.8", "172.32.0.1", "[2606:4700::1111]"])(
    "treats %s as public",
    (host) => {
      expect(isPrivateHost(host)).toBe(false);
    },
  );
});

describe("checkAddress", () => {
  it("requires https and a public host", () => {
    expect(checkAddress("https://mcp.example.com/mcp", false).hostname).toBe("mcp.example.com");
    expect(() => checkAddress("http://mcp.example.com/mcp", false)).toThrow(BlockedAddressError);
    expect(() => checkAddress("https://169.254.169.254/latest", false)).toThrow(/private network/);
    // The form a URL parser normalises a decimal address to.
    expect(() => checkAddress("https://2130706433/", false)).toThrow(/private network/);
  });

  it("allows private hosts and http when the deployment says so, but nothing stranger", () => {
    expect(checkAddress("http://127.0.0.1:9000/mcp", true).port).toBe("9000");
    expect(() => checkAddress("file:///etc/passwd", true)).toThrow(BlockedAddressError);
  });
});

describe("guardedFetch", () => {
  const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } });

  it("refuses a private address without calling it", async () => {
    const seen: string[] = [];
    const guarded = guardedFetch(async (input) => {
      seen.push(String(input));
      return new Response("ok");
    }, false);
    await expect(guarded("https://10.0.0.5/mcp")).rejects.toThrow(BlockedAddressError);
    expect(seen).toEqual([]);
  });

  it("follows redirects itself and refuses one that leads inside", async () => {
    const seen: string[] = [];
    const guarded = guardedFetch(async (input, init) => {
      seen.push(`${init?.method ?? "GET"} ${String(input)}`);
      expect(init?.redirect).toBe("manual");
      if (String(input) === "https://a.example/start") return redirect("https://b.example/next");
      if (String(input) === "https://b.example/next") return redirect("http://169.254.169.254/latest/meta-data");
      return new Response("secret");
    }, false);
    await expect(guarded("https://a.example/start")).rejects.toThrow(BlockedAddressError);
    expect(seen).toEqual(["GET https://a.example/start", "GET https://b.example/next"]);
  });

  it("repeats the request for a 307 and switches to GET for a 302", async () => {
    const seen: { method: string; url: string; body: unknown }[] = [];
    const guarded = guardedFetch(async (input, init) => {
      seen.push({ method: init?.method ?? "GET", url: String(input), body: init?.body });
      if (String(input).endsWith("/one")) return redirect("/two", 307);
      if (String(input).endsWith("/two")) return redirect("/three", 302);
      return new Response("done");
    }, false);
    const response = await guarded("https://a.example/one", { method: "POST", body: "{}" });
    expect(await response.text()).toBe("done");
    expect(seen).toEqual([
      { method: "POST", url: "https://a.example/one", body: "{}" },
      { method: "POST", url: "https://a.example/two", body: "{}" },
      { method: "GET", url: "https://a.example/three", body: undefined },
    ]);
  });

  it.each([false, true])(
    "gives another origin neither the credentials nor the body (private hosts allowed: %s)",
    async (allowPrivate) => {
      const seen: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
      const guarded = guardedFetch(async (input, init) => {
        const url = String(input);
        seen.push({
          url,
          method: init?.method ?? "GET",
          headers: Object.fromEntries(new Headers(init?.headers)),
          body: init?.body,
        });
        if (url === "https://a.example/found") return redirect("https://b.example/landed", 302);
        if (url === "https://a.example/moved") return redirect("https://b.example/landed", 307);
        if (url === "https://a.example/here") return redirect("/landed", 307);
        return new Response("ok");
      }, allowPrivate);
      const credentials = {
        authorization: "Bearer secret",
        cookie: "session=1",
        "proxy-authorization": "Basic c2VjcmV0",
        accept: "application/json",
      };
      await guarded("https://a.example/found", { method: "POST", headers: credentials, body: "{}" });
      expect(seen.at(-1)).toEqual({
        url: "https://b.example/landed",
        method: "GET",
        headers: { accept: "application/json" },
        body: undefined,
      });
      await guarded("https://a.example/moved", { headers: credentials });
      expect(seen.at(-1)).toEqual({
        url: "https://b.example/landed",
        method: "GET",
        headers: { accept: "application/json" },
        body: undefined,
      });
      // A 307 would send the body on as it is: to another origin, it is not followed.
      const before = seen.length;
      await expect(
        guarded("https://a.example/moved", { method: "POST", headers: credentials, body: "{}" }),
      ).rejects.toThrow(BlockedAddressError);
      expect(seen.slice(before).map((each) => each.url)).toEqual(["https://a.example/moved"]);
      // The same origin is given everything again.
      await guarded("https://a.example/here", { method: "POST", headers: credentials, body: "{}" });
      expect(seen.at(-1)).toEqual({
        url: "https://a.example/landed",
        method: "POST",
        headers: credentials,
        body: "{}",
      });
    },
  );

  it("gives up on a redirect loop", async () => {
    const guarded = guardedFetch(async () => redirect("https://a.example/again"), false);
    await expect(guarded("https://a.example/again")).rejects.toThrow(/Too many redirects/);
  });

  it("is the plain fetch when private hosts are allowed", async () => {
    const guarded = guardedFetch(async (input) => new Response(String(input)), true);
    expect(await (await guarded("http://127.0.0.1:1/x")).text()).toBe("http://127.0.0.1:1/x");
  });

  it("allows plain http to a public host when asked to, and still nothing private", async () => {
    const seen: string[] = [];
    const guarded = guardedFetch(
      async (input) => {
        seen.push(String(input));
        return new Response("ok");
      },
      false,
      { allowHttp: true },
    );
    expect(await (await guarded("http://example.com/page")).text()).toBe("ok");
    await expect(guarded("http://127.0.0.1:3000/")).rejects.toThrow(BlockedAddressError);
    await expect(guarded("ftp://example.com/file")).rejects.toThrow(/not supported/);
    expect(seen).toEqual(["http://example.com/page"]);
    // Without the option, http stays refused: credentials do not travel in the clear.
    await expect(guardedFetch(async () => new Response("x"), false)("http://example.com/")).rejects.toThrow(
      /must start with https/,
    );
  });

  it("refuses a public name that points at a private address, where names can be looked up", async () => {
    const seen: string[] = [];
    const lookups: string[] = [];
    const guarded = guardedFetch(
      async (input) => {
        seen.push(String(input));
        return String(input).includes("hop")
          ? new Response(null, {
              status: 302,
              headers: { location: "https://inside.example/secret" },
            })
          : new Response("ok");
      },
      false,
      {
        resolve: async (hostname) => {
          lookups.push(hostname);
          if (hostname === "inside.example") return ["100.115.166.39"];
          if (hostname === "six.example") return ["93.184.215.14", "fd00::1"];
          if (hostname === "gone.example") throw new Error("ENOTFOUND");
          return ["93.184.215.14"];
        },
      },
    );
    expect(await (await guarded("https://public.example/")).text()).toBe("ok");
    await expect(guarded("https://inside.example/")).rejects.toThrow(
      /inside\.example points at a private network \(100\.115\.166\.39\)/,
    );
    // Any one private address among several is enough.
    await expect(guarded("https://six.example/")).rejects.toThrow(/fd00::1/);
    // A redirect is looked up too, before it is followed.
    await expect(guarded("https://public.example/hop")).rejects.toThrow(/inside\.example/);
    expect(seen).toEqual(["https://public.example/", "https://public.example/hop"]);
    // A name that cannot be looked up is left to fail in the request itself.
    expect(await (await guarded("https://gone.example/")).text()).toBe("ok");
    // An address written as numbers needs no lookup.
    await guarded("https://93.184.215.14/");
    expect(lookups).not.toContain("93.184.215.14");
  });

  it("lets the one origin the deployment named be on a private network, and nothing else", async () => {
    const executor = "https://executor.tailnet.example:8443";
    const seen: string[] = [];
    const guarded = guardedFetch(
      async (input) => {
        seen.push(String(input));
        if (String(input).endsWith("/start")) return redirect(`${executor}/api/auth/token`);
        if (String(input).endsWith("/away")) return redirect("https://other.tailnet.example/");
        return new Response("ok");
      },
      false,
      {
        resolve: async (hostname) => (hostname.endsWith("tailnet.example") ? ["100.94.124.248"] : ["93.184.215.14"]),
        trustedOrigins: [executor],
      },
    );
    expect(await (await guarded(`${executor}/mcp`)).text()).toBe("ok");
    // A redirect on the same origin, as a sign-in's metadata and token endpoints are, goes through.
    expect(await (await guarded(`${executor}/start`)).text()).toBe("ok");
    // Another host on the same private network is still refused, directly or by a redirect.
    await expect(guarded("https://other.tailnet.example/mcp")).rejects.toThrow(/private network/);
    await expect(guarded(`${executor}/away`)).rejects.toThrow(/other\.tailnet\.example/);
    // The same host on another port or scheme is another origin.
    await expect(guarded("https://executor.tailnet.example/mcp")).rejects.toThrow(/private network/);
    expect(seen).toEqual([`${executor}/mcp`, `${executor}/start`, `${executor}/api/auth/token`, `${executor}/away`]);
    expect(
      checkAddress("https://100.94.124.248:8443/mcp", false, { trustedOrigins: ["https://100.94.124.248:8443"] }).port,
    ).toBe("8443");
    expect(() =>
      checkAddress("https://100.94.124.248/mcp", false, { trustedOrigins: ["https://100.94.124.248:8443"] }),
    ).toThrow(BlockedAddressError);
  });

  it("hands a redirect back when the caller asked to follow them itself", async () => {
    const guarded = guardedFetch(
      async () => new Response(null, { status: 301, headers: { location: "https://b.example/" } }),
      false,
    );
    const response = await guarded("https://a.example/", { redirect: "manual" });
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("https://b.example/");
  });
});
