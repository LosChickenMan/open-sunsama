/**
 * Safe conditional write for a CalDAV VTODO.
 *
 * Fetches the current resource before updating it, preserves its existing
 * properties through the supplied patcher, and uses If-Match with the
 * freshly-read ETag. A 412 is returned as a conflict, never force-written.
 */
export type SafeVTodoWriteResult =
  | { kind: "written"; etag: string }
  | { kind: "conflict" };

export interface SafeVTodoWriteInput {
  url: string;
  authorization: string;
  expectedEtag: string | null;
  createBody: string;
  patchExisting: (icalData: string) => string;
}

export async function putVTodoSafely(
  input: SafeVTodoWriteInput
): Promise<SafeVTodoWriteResult> {
  const headers: Record<string, string> = {
    Authorization: input.authorization,
    "Content-Type": "text/calendar; charset=utf-8",
  };

  let body: string;
  let creating = !input.expectedEtag;

  if (input.expectedEtag) {
    const current = await fetch(input.url, {
      method: "GET",
      headers: { Authorization: input.authorization },
    });

    if (current.status === 404 || current.status === 410) {
      await current.body?.cancel();
      creating = true;
      body = input.createBody;
    } else {
      if (!current.ok) {
        const detail = await current.text();
        throw new Error(
          `Radicale GET returned HTTP ${current.status}: ${detail.slice(0, 250)}`
        );
      }

      const currentEtag = current.headers.get("etag");

      if (!currentEtag) {
        await current.body?.cancel();
        throw new Error(
          "Radicale GET did not return an ETag; refusing unsafe update"
        );
      }

      // A different ETag means the remote changed after our saved baseline.
      if (currentEtag !== input.expectedEtag) {
        await current.body?.cancel();
        return { kind: "conflict" };
      }

      const currentIcs = await current.text();
      body = input.patchExisting(currentIcs);
      headers["If-Match"] = currentEtag;
    }
  } else {
    body = input.createBody;
  }

  if (creating) {
    headers["If-None-Match"] = "*";
  }

  let response = await fetch(input.url, {
    method: "PUT",
    headers,
    body,
  });

  // The resource could disappear after GET but before PUT. Recreate only
  // with If-None-Match so an object created concurrently is not overwritten.
  if (
    response.status === 404 &&
    input.expectedEtag &&
    headers["If-Match"]
  ) {
    await response.body?.cancel();
    delete headers["If-Match"];
    headers["If-None-Match"] = "*";

    response = await fetch(input.url, {
      method: "PUT",
      headers,
      body: input.createBody,
    });
  }

  if (response.status === 412) {
    await response.body?.cancel();
    return { kind: "conflict" };
  }

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(
      `Radicale PUT returned HTTP ${response.status}: ${detail.slice(0, 250)}`
    );
  }

  let etag = response.headers.get("etag");

  if (!etag) {
    const verification = await fetch(input.url, {
      method: "GET",
      headers: { Authorization: input.authorization },
    });

    if (!verification.ok) {
      const detail = await verification.text();
      throw new Error(
        `Could not verify updated reminder ETag: HTTP ${verification.status}: ${detail.slice(0, 200)}`
      );
    }

    etag = verification.headers.get("etag");
    await verification.body?.cancel();
  }

  if (!etag) {
    throw new Error(
      "Updated reminder did not return an ETag; sync baseline was not advanced"
    );
  }

  return { kind: "written", etag };
}
