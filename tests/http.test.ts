import { afterAll, beforeEach, afterEach, expect, spyOn, test } from "bun:test";
import { ORIGIN, request } from "../src/http";
import * as session from "../src/session";

const send = spyOn(globalThis, "fetch");
const signedIn = spyOn(session, "hasSession");
const cookie = spyOn(session, "cookieHeader");
const absorb = spyOn(session, "absorb");

afterEach(() => {
  for (const spy of [send, signedIn, cookie, absorb]) spy.mockReset();
});

afterAll(() => {
  for (const spy of [send, signedIn, cookie, absorb]) spy.mockRestore();
});

beforeEach(() => {
  signedIn.mockReturnValue(true);
  cookie.mockReturnValue("test=fixture");
  absorb.mockImplementation(() => {});
  send.mockResolvedValue(new Response("ok"));
});

test("rejects an off-origin initial session request before sending it", async () => {
  await expect(request("https://example.org/")).rejects.toMatchObject({ code: "forbidden" });
  expect(send).not.toHaveBeenCalled();
});

test.each([ORIGIN + ".example.org", ORIGIN + ":8443", "http://www.goodreads.com", "https://example.org"])(
  "stops before replaying a form to %s",
  async (destination) => {
    send.mockResolvedValueOnce(Response.redirect(destination, 307));
    await expect(request("/review", { method: "POST", form: { text: "fixture" } })).rejects.toMatchObject({ code: "forbidden" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(absorb).toHaveBeenCalledTimes(1);
  },
);

test("follows relative redirects with updated cookies and converts POST to GET", async () => {
  send.mockResolvedValueOnce(new Response(null, { status: 303, headers: { location: "/done" } }));
  absorb.mockImplementationOnce(() => { cookie.mockReturnValue("test=updated"); });
  const result = await request("/review", { method: "POST", form: { text: "fixture" } });
  expect(result.url).toBe(ORIGIN + "/done");
  expect(send.mock.calls[1][1]).toMatchObject({ method: "GET", headers: { cookie: "test=updated" } });
  expect(send.mock.calls[1][1]?.body).toBeUndefined();
});

test("allows the anonymous API origin without forwarding its headers elsewhere", async () => {
  send.mockResolvedValueOnce(Response.redirect("https://example.org/", 302));
  await expect(request("https://api.example.org/graphql", { anonymous: true, headers: { "x-api-key": "fixture" } }))
    .rejects.toMatchObject({ code: "forbidden" });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1]?.headers).not.toHaveProperty("cookie");
  expect(absorb).not.toHaveBeenCalled();
});
