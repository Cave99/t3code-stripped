import type { PullRequestReviewPosition } from "@t3tools/contracts";
import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";

/** `new` numbers a line in the PR's head, `old` in its base. */
export type ReviewLineSide = "new" | "old";

export interface ReviewPatchPosition {
  readonly position: PullRequestReviewPosition;
  /** Base path when the file was renamed; omitted otherwise. */
  readonly oldPath?: string;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Git quotes a name holding a tab, quote or backslash, and ends an unquoted name holding a space
 * with a tab, so the first literal tab is never part of what the file is called.
 */
function headerPath(line: string, prefix: string): string | null {
  const rest = line.slice(4);
  const tab = rest.indexOf("\t");
  const token = tab === -1 ? rest : rest.slice(0, tab);
  const path = token.startsWith('"') ? unquoteGitPatchPath(token) : token;
  return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

/** Where a line of `path` sits in a unified patch, or null when the patch does not show it. */
export function reviewPositionInPatch(
  patch: string,
  path: string,
  line: number,
  side: ReviewLineSide,
): ReviewPatchPosition | null {
  let oldPath: string | null = null;
  let renamedFrom: string | undefined;
  let inFile = false;
  let inHunks = false;
  let oldLine = 0;
  let newLine = 0;
  const located = (position: PullRequestReviewPosition): ReviewPatchPosition =>
    renamedFrom === undefined ? { position } : { position, oldPath: renamedFrom };
  for (const text of patch.split("\n")) {
    if (text.startsWith("diff --git ")) {
      oldPath = null;
      renamedFrom = undefined;
      inFile = false;
      inHunks = false;
    } else if (!inHunks && text.startsWith("--- ")) {
      oldPath = headerPath(text, "a/");
    } else if (!inHunks && text.startsWith("+++ ")) {
      inFile = (headerPath(text, "b/") ?? oldPath) === path;
      renamedFrom = inFile && oldPath !== null && oldPath !== path ? oldPath : undefined;
    } else if (text.startsWith("@@")) {
      // Every file's hunks count, so another file's `+++ ` source line is never a header.
      const header = HUNK_HEADER.exec(text);
      if (header === null) continue;
      inHunks = true;
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
    } else if (inFile && inHunks) {
      if (text.startsWith("+")) {
        if (side === "new" && newLine === line) return located({ kind: "added", newLine });
        newLine += 1;
      } else if (text.startsWith("-")) {
        if (side === "old" && oldLine === line) return located({ kind: "deleted", oldLine });
        oldLine += 1;
      } else if (text.startsWith(" ")) {
        if ((side === "new" ? newLine : oldLine) === line) {
          return located({
            kind: "context",
            oldLine,
            newLine,
            side: side === "new" ? "right" : "left",
          });
        }
        oldLine += 1;
        newLine += 1;
      }
    }
  }
  return null;
}
