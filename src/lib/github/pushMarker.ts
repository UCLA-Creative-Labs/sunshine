// Hidden marker appended to issues created by "push to GitHub". It names the
// task and the push lock that created the issue, so the `opened` webhook links
// exactly that push instead of guessing from whichever task is pending.
//
// Issue bodies are attacker-controlled: the pattern starts with a literal (no
// leading \s*, which backtracks quadratically on long whitespace) and only
// accepts values Postgres can compare, so a malformed marker is ignored
// instead of failing the webhook forever. Task ids are capped to fit int4.
const MARKER_SOURCE = '<!-- sunshine-push task=(\\d{1,9}) at=(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z) -->';
const MARKER = new RegExp(MARKER_SOURCE);
// The route appends its marker last; a marker pasted earlier in the
// description must not win. Still linear: every attempt starts at the prefix.
const TRAILING_MARKER = new RegExp(`${MARKER_SOURCE}\\s*$`);
const ALL_MARKERS = new RegExp(MARKER_SOURCE, 'g');
// Postgres has no year 0; any real push lock is far later than this.
const EARLIEST_PUSH = Date.UTC(2000, 0, 1);

export interface PushMarker {
    taskId: number;
    pendingAt: string;
}

export function appendPushMarker(body: string, taskId: number | string, pendingAt: string): string {
    return `${body}\n\n<!-- sunshine-push task=${taskId} at=${pendingAt} -->`;
}

export function parsePushMarker(body: string | null): PushMarker | null {
    const match = body?.match(TRAILING_MARKER);
    if (!match) return null;
    const pendingAt = match[2];
    // Rejects dates Postgres would refuse: month 13 (no round-trip) or year 0.
    const time = Date.parse(pendingAt);
    if (Number.isNaN(time) || time < EARLIEST_PUSH || new Date(time).toISOString() !== pendingAt) return null;
    return { taskId: Number(match[1]), pendingAt };
}

// The marker is plumbing; never copy it into portal descriptions or chat
// notifications, wherever later GitHub edits moved it in the body.
export function stripPushMarker(body: string | null): string | null {
    if (body === null || !MARKER.test(body)) return body;
    return body.replace(ALL_MARKERS, '').trimEnd();
}
