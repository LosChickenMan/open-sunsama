import { afterEach, describe, expect, it, vi } from "vitest";
import { putVTodoSafely } from "./caldav-write.js";
import { patchExistingVTodo } from "./task-sync.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const authorization = "Basic test-credentials";
const url = "http://radicale:5232/radicale/open-sunsama-reminders/test.ics";
const oldEtag = '"v1"';
const newEtag = '"v2"';

const remoteIcs = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VTODO",
  "UID:iphone-reminder-123",
  "DTSTAMP:20261227T000000Z",
  "SUMMARY:Old title",
  "DESCRIPTION:Old notes",
  "DUE;VALUE=DATE:20261220",
  "PRIORITY:5",
  "STATUS:NEEDS-ACTION",
  "PERCENT-COMPLETE:0",
  "SEQUENCE:7",
  "X-APPLE-SORT-ORDER:123456",
  "BEGIN:VALARM",
  "ACTION:DISPLAY",
  "TRIGGER:-PT15M",
  "DESCRIPTION:Reminder",
  "END:VALARM",
  "END:VTODO",
  "END:VCALENDAR",
  "",
].join("\r\n");

const task = {
  id: "task-test",
  title: "Updated by Sunsama",
  notes: "Updated notes",
  priority: "P1",
  completedAt: null,
  createdAt: new Date("2026-12-20T10:00:00Z"),
  updatedAt: new Date("2026-12-27T10:00:00Z"),
  scheduledDate: "2026-12-28",
} as unknown as Parameters<typeof patchExistingVTodo>[2];

describe("patchExistingVTodo", () => {
  it("updates Sunsama fields while preserving Apple properties and alarms", () => {
    const result = patchExistingVTodo(
      remoteIcs,
      "iphone-reminder-123",
      task
    );

    expect(result).toContain("UID:iphone-reminder-123");
    expect(result).toContain("SUMMARY:Updated by Sunsama");
    expect(result).toContain("DESCRIPTION:Updated notes");
    expect(result).toContain("DUE;VALUE=DATE:20261228");
    expect(result).toContain("PRIORITY:3");
    expect(result).toContain("STATUS:NEEDS-ACTION");
    expect(result).toContain("SEQUENCE:8");

    expect(result).toContain("X-APPLE-SORT-ORDER:123456");
    expect(result).toContain("BEGIN:VALARM");
    expect(result).toContain("TRIGGER:-PT15M");
    expect(result).toContain("END:VALARM");
  });

  it("updates DTSTART when it is the only existing date property", () => {
    const ics = remoteIcs
      .replace("DUE;VALUE=DATE:20261220\r\n", "")
      .replace("SUMMARY:Old title", "SUMMARY:Old title\r\nDTSTART;VALUE=DATE:20261220");

    const result = patchExistingVTodo(
      ics,
      "iphone-reminder-123",
      task
    );

    expect(result).toContain("DTSTART;VALUE=DATE:20261228");
    expect(result).not.toContain("DUE;VALUE=DATE:");
  });

  it("refuses to patch a different UID", () => {
    expect(() =>
      patchExistingVTodo(remoteIcs, "wrong-uid", task)
    ).toThrow(/not found; refusing unsafe CalDAV update/);
  });
});

describe("putVTodoSafely", () => {
  it("returns conflict when the remote ETag changed before the GET", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(remoteIcs, {
        status: 200,
        headers: { ETag: newEtag },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await putVTodoSafely({
      url,
      authorization,
      expectedEtag: oldEtag,
      createBody: "new VTODO",
      patchExisting: () => "patched VTODO",
    });

    expect(result).toEqual({ kind: "conflict" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns conflict when PUT receives HTTP 412 after the fresh GET", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(remoteIcs, {
          status: 200,
          headers: { ETag: oldEtag },
        })
      )
      .mockResolvedValueOnce(
        new Response("Precondition Failed", { status: 412 })
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await putVTodoSafely({
      url,
      authorization,
      expectedEtag: oldEtag,
      createBody: "new VTODO",
      patchExisting: (ics) => ics.replace(
        "SUMMARY:Old title",
        "SUMMARY:Patched title"
      ),
    });

    expect(result).toEqual({ kind: "conflict" });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const putInit = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(putInit.method).toBe("PUT");
    expect(putInit.headers).toMatchObject({ "If-Match": oldEtag });
    expect(putInit.body).toContain("SUMMARY:Patched title");
  });

  it("returns the new ETag after a successful conditional update", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(remoteIcs, {
          status: 200,
          headers: { ETag: oldEtag },
        })
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 204,
          headers: { ETag: newEtag },
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await putVTodoSafely({
      url,
      authorization,
      expectedEtag: oldEtag,
      createBody: "new VTODO",
      patchExisting: () => "patched VTODO",
    });

    expect(result).toEqual({ kind: "written", etag: newEtag });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses If-None-Match when creating a new reminder", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 201,
        headers: { ETag: newEtag },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await putVTodoSafely({
      url,
      authorization,
      expectedEtag: null,
      createBody: "new VTODO",
      patchExisting: () => "unused",
    });

    expect(result).toEqual({ kind: "written", etag: newEtag });

    const putInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(putInit.headers).toMatchObject({ "If-None-Match": "*" });
    expect(putInit.body).toBe("new VTODO");
  });

  it("safely recreates an object deleted between GET and PUT", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(remoteIcs, {
          status: 200,
          headers: { ETag: oldEtag },
        })
      )
      .mockResolvedValueOnce(
        new Response("Not Found", { status: 404 })
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 201,
          headers: { ETag: newEtag },
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await putVTodoSafely({
      url,
      authorization,
      expectedEtag: oldEtag,
      createBody: "recreated VTODO",
      patchExisting: () => "patched VTODO",
    });

    expect(result).toEqual({ kind: "written", etag: newEtag });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const recreateInit = fetchMock.mock.calls[2]?.[1] as RequestInit;
    expect(recreateInit.headers).toMatchObject({ "If-None-Match": "*" });
    expect(recreateInit.headers).not.toHaveProperty("If-Match");
    expect(recreateInit.body).toBe("recreated VTODO");
  });
});
