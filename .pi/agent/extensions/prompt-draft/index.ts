/**
 * Keeps the prompt being written in pi's editor on disk, so that a
 * power failure or a crash loses at most the last `SAVE_DELAY_MS` of
 * typing, and puts it back in the editor when pi next opens the
 * session. Sending the prompt deletes the draft.
 *
 * Each pi process picks a random owner ID when it opens a session, and
 * keeps its draft in `drafts/<owner-id>.json`, in pi's agent directory,
 * while it listens on the socket `drafts/<owner-id>.sock`.
 * The operating system closes a socket when its process dies, so a
 * draft whose socket refuses connections is free: no running pi writes
 * it. On Windows, a named pipe per owner ID plays the socket's part.
 *
 * When pi opens a session, it takes the newest free draft of that
 * session, by renaming the file to its own owner ID, so that the draft
 * is never in two files or in none, and of two pi processes taking the
 * same draft, only one succeeds. At startup, when the session has no
 * draft to restore, it takes the newest free draft left in the same
 * working directory by a session that has no file. pi writes a
 * session's file only once it holds a message, so a crash while typing
 * the first prompt leaves such a draft, as does a session run with
 * `--no-session`. A notice tells what was restored and which drafts
 * remain.
 */

import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { access, mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { dirname, join } from "node:path";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";

/** pi's rule for the session IDs it creates. */
const SessionIdSchema = Type.String({
  pattern: "^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$",
});

/** Checks that a value is a session ID that pi could have created. */
const SessionIdValidator = Compile(SessionIdSchema);

/** What a draft file holds. */
const DraftSchema = Type.Object({
  /**
   * The session the draft was written in, or `null` when pi gave no
   * session ID that it could have created.
   */
  sessionId: Type.Union([SessionIdSchema, Type.Null()]),
  /**
   * The path of pi's file for the session, or `null` for a session run
   * without one.
   */
  sessionPath: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  /** The working directory of the pi that saved the draft. */
  workingDir: Type.String({ minLength: 1 }),
  /** The prompt's text, never empty, because clearing it deletes it. */
  text: Type.String({ minLength: 1 }),
  /**
   * When the draft was saved, in milliseconds since the Unix epoch,
   * from JavaScript's wall clock, `Date.now()`.
   */
  savedAtMs: Type.Number({ minimum: 0 }),
});

/** A draft, as a draft file holds it. */
type Draft = Static<typeof DraftSchema>;

/**
 * Checks that a value holds a draft. Fields it does not know are
 * allowed, because they may come from a later version of this
 * extension.
 */
const DraftValidator = Compile(DraftSchema);

/** A free draft, whose owner no longer runs, and where it was read. */
interface FreeDraft {
  path: string;
  draft: Draft;
}

/** The session this pi has open, as its drafts record it. */
interface Session {
  id: string | null;
  path: string | null;
  workingDir: string;
}

/**
 * What came of taking a free draft: its text was put in the empty
 * editor (`restored`), the editor already showed the same text
 * (`matched`), the draft was left where it was because the editor held
 * other text or this pi was closing (`declined`), or another pi took it
 * first (`gone`).
 */
type DraftTakeOutcome = "restored" | "matched" | "declined" | "gone";

/** What came of taking the newest of several free drafts. */
interface DraftTaking {
  /** What came of the last take tried, or `null` if none was tried. */
  outcome: Exclude<DraftTakeOutcome, "gone"> | null;
  /** Number of the drafts that stay where they are. */
  remainingCount: number;
}

/** The free drafts that a restore left where they were. */
interface DraftsLeft {
  /** Number of drafts of this session. */
  hereCount: number;
  /** Number of drafts of other sessions, counted only at startup. */
  elsewhereCount: number;
}

/** The editor, as this extension needs it. */
interface PromptEditor {
  text(): string;
  setText(text: string): void;
}

/** Shows `message` to the user, at `level`. */
type Notify = (message: string, level: "info" | "warning") => void;

/**
 * Runs `task` after all tasks given to the same queue before it, one at
 * a time. Returns the task's result, or `undefined` when the task
 * fails.
 */
type Enqueue = <T>(task: () => Promise<T>) => Promise<T | undefined>;

/** The name this extension goes by in pipe names and notices. */
const EXTENSION_NAME = "prompt-draft";

/** The suffix of a draft file's name, after its owner ID. */
const DRAFT_FILE_SUFFIX = ".json";

/**
 * The suffix of the temporary file a draft is written to before it is
 * renamed into place.
 */
const TEMP_FILE_SUFFIX = "~";

/** The suffix of an owner socket's file name, after its owner ID. */
const OWNER_SOCKET_SUFFIX = ".sock";

/**
 * Random bytes in an owner ID. Eight give 2^64 owner IDs, so that two
 * pi processes ever picking the same one is too unlikely to matter, and
 * an owner ID is never reused: a socket that refuses connections stays
 * dead, and anyone can delete it.
 */
const OWNER_ID_BYTES = 8;

/** An owner ID, as `OWNER_ID_BYTES` random bytes in lowercase hex. */
const OWNER_ID_PATTERN = new RegExp(`^[0-9a-f]{${OWNER_ID_BYTES * 2 /* hex digits per byte */}}$`);

/**
 * Longest socket path, in bytes, that the system can hold: 107 on
 * Linux, and 103 on macOS and the BSDs. Node does not reject a longer
 * path; it instead cuts it to fit, both when listening and when
 * connecting. In such case, a socket ends up under another name.
 */
const SOCKET_PATH_BYTES_MAX = process.platform === "linux" ? 107 : 103;

/** Idle time after the last keystroke before the draft is written. */
const SAVE_DELAY_MS = 200;

/**
 * Largest draft written, in bytes, so that a runaway paste cannot make
 * every keystroke rewrite and fsync megabytes.
 */
const DRAFT_BYTES_MAX = 1 << 20;

/**
 * Most owner IDs read from the drafts' directory, so that a directory
 * filled by some other bug cannot stall pi.
 */
const OWNER_IDS_MAX = 1 << 8;

/**
 * Longest wait for an owner socket to answer. The system answers for
 * the owner, even one too busy to run any code, so an answer comes in a
 * few milliseconds, and only a machine under heavy load waits longer.
 * A socket that does not answer in time is taken to be listening, so
 * that such a machine delays taking a draft rather than taking one
 * that is in use.
 */
const OWNER_TIMEOUT_MS = 100;

/**
 * The system's code for `error`, such as `ENOENT`, or `undefined` when
 * it has none.
 */
function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** The text that tells the user what `error` is. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A new owner ID, picked at random. */
function newOwnerId(): string {
  const ownerId = randomBytes(OWNER_ID_BYTES).toString("hex");
  assert(OWNER_ID_PATTERN.test(ownerId));
  return ownerId;
}

/**
 * The drafts' directory, in pi's agent directory, which `--agent-dir`
 * and `PI_CODING_AGENT_DIR` move. pi applies `--agent-dir` only after
 * loading its modules, so the path is read at each use, never kept.
 */
function draftDir(): string {
  return join(getAgentDir(), "drafts");
}

/** The draft of the pi with owner ID `ownerId`. */
function draftPath(ownerId: string): string {
  assert(OWNER_ID_PATTERN.test(ownerId));
  return join(draftDir(), `${ownerId}${DRAFT_FILE_SUFFIX}`);
}

/**
 * Where the pi with owner ID `ownerId` listens: a socket file beside
 * its draft, or a named pipe on Windows, which has no socket files.
 */
function ownerAddress(ownerId: string): string {
  assert(OWNER_ID_PATTERN.test(ownerId));
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\pi-${EXTENSION_NAME}-${ownerId}`;
  } else {
    return join(draftDir(), `${ownerId}${OWNER_SOCKET_SUFFIX}`);
  }
}

/** Whether the system can hold `address` as a socket path uncut. */
function fitsSocketPath(address: string): boolean {
  if (process.platform === "win32") {
    // A named pipe is not a path, and its name may be far longer.
    return true;
  } else {
    return Buffer.byteLength(address, "utf8") <= SOCKET_PATH_BYTES_MAX;
  }
}

/** Whether a process listens on `address`. */
function isSomeoneListening(address: string): Promise<boolean> {
  if (fitsSocketPath(address)) {
    return new Promise((resolve) => {
      const socket = createConnection(address);
      let done = false;
      const finish = (listening: boolean) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          socket.destroy();
          resolve(listening);
        }
      };
      const timer = setTimeout(() => finish(true), OWNER_TIMEOUT_MS);
      socket.once("connect", () => finish(true));
      socket.once("error", (error) => {
        // No socket, or one that no process listens on, means no owner.
        // Any other error, such as a denied permission, is taken to mean
        // an owner, for the same reason as a timeout.
        const code = errorCode(error);
        finish(code !== "ENOENT" && code !== "ECONNREFUSED");
      });
    });
  } else {
    // `listen` refuses a path that does not fit, so no owner listens on
    // it, and connecting to the cut path could reach another socket.
    return Promise.resolve(false);
  }
}

/**
 * Listens on `address`, without keeping pi running once everything
 * else is done.
 */
async function listen(address: string): Promise<Server> {
  if (fitsSocketPath(address)) {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(address, () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.unref();
    if (process.platform === "win32") {
      // A named pipe is not a file, so there is nothing to look for.
    } else {
      // Node reports the path it was given, even when it cut it, so only
      // the file shows that `SOCKET_PATH_BYTES_MAX` kept the path whole.
      assert(await fileExists(address));
    }
    return server;
  } else {
    throw new Error(
      `socket path is ${Buffer.byteLength(address, "utf8")} bytes, `
        + `longer than the ${SOCKET_PATH_BYTES_MAX} the system allows: `
        + address,
    );
  }
}

/**
 * Stops `server` listening, which makes its owner's draft free, and
 * deletes its socket file, if it has one.
 */
async function closeServer(server: Server): Promise<void> {
  const address = server.address();
  assert(typeof address === "string");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (process.platform === "win32") {
    // A named pipe is not a file, so there is nothing to look for.
  } else {
    // Closing a server deletes its socket file.
    assert(!(await fileExists(address)));
  }
}

/** Whether a file exists at `path`. */
async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
    return false;
  }
}

/** Reads the file at `path` as UTF-8, or returns `null` if it is absent. */
async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
    return null;
  }
}

/** Deletes the file at `path`, when there is one. */
async function deleteIfExists(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
    return;
  }
}

/**
 * The owner ID in the file name `name`, when the name is an owner ID
 * then `suffix`, or `null` otherwise. A temporary file left by a write
 * cut short has another suffix, so it names no draft.
 */
function ownerIdIn(name: string, suffix: string): string | null {
  if (!name.endsWith(suffix)) {
    return null;
  }
  const ownerId = name.slice(0, -suffix.length);
  if (!OWNER_ID_PATTERN.test(ownerId)) {
    return null;
  }
  return ownerId;
}

/** The owner IDs of the drafts and sockets in the drafts' directory. */
async function ownerIdsOnDisk(): Promise<string[]> {
  const ownerIds = new Set<string>();
  for (const name of await readdir(draftDir())) {
    const ownerId = ownerIdIn(name, DRAFT_FILE_SUFFIX)
      ?? ownerIdIn(name, OWNER_SOCKET_SUFFIX);
    if (ownerId !== null) {
      ownerIds.add(ownerId);
    }
  }
  return [...ownerIds].slice(0, OWNER_IDS_MAX);
}

/**
 * Reads the draft at `path`. Returns `null` when there is none. A file
 * that does not hold a draft is left alone and read as none, because
 * it may belong to a later version of this extension.
 */
async function readDraft(path: string): Promise<Draft | null> {
  const content = await readIfExists(path);
  if (content !== null) {
    try {
      const value = JSON.parse(content);
      if (DraftValidator.Check(value)) {
        return value;
      }
    } catch {}
  }
  return null;
}

/**
 * The free drafts in the drafts' directory, apart from the one of
 * `ownOwnerId`, which is this pi's. Deletes the sockets that dead
 * owners left behind on the way, which cannot race with an owner that
 * is starting, because an owner ID is never reused.
 */
async function freeDrafts(ownOwnerId: string): Promise<FreeDraft[]> {
  const ownerIds = (await ownerIdsOnDisk()).filter((id) => id !== ownOwnerId);
  // Asking every owner at once bounds the wait by a single timeout.
  const drafts = (await Promise.all(ownerIds.map(async (ownerId) => {
    if (await isSomeoneListening(ownerAddress(ownerId))) {
      return [];
    }
    if (process.platform === "win32") {
      // A named pipe is not a file, so a dead owner leaves none behind.
    } else {
      await deleteIfExists(ownerAddress(ownerId));
    }
    const path = draftPath(ownerId);
    const draft = await readDraft(path);
    if (draft === null) {
      return [];
    }
    return [{ path, draft }];
  }))).flatMap((drafts) => drafts);
  assert(drafts.length <= OWNER_IDS_MAX);
  assert(!drafts.some((free) => free.path === draftPath(ownOwnerId)));
  return drafts;
}

/**
 * Writes `draft` to a temporary file, fsyncs it, then renames it over
 * `path`, so that a power failure leaves either the old draft or the
 * new one, never a torn file. Callers must not run two writes to the
 * same path at once, because both would use the same temporary file.
 */
async function writeDraft(draft: Draft, path: string): Promise<void> {
  // A draft that `readDraft` would reject could never be restored.
  assert(DraftValidator.Check(draft));
  assert(draft.text.length > 0);
  assert(Buffer.byteLength(draft.text, "utf8") <= DRAFT_BYTES_MAX);
  assert(path.endsWith(DRAFT_FILE_SUFFIX));
  // Something outside pi may have deleted the directory since pi made
  // it at the session's start.
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}${TEMP_FILE_SUFFIX}`;
  const tempFile = await open(tempPath, "w");
  try {
    await tempFile.writeFile(JSON.stringify(draft), "utf8");
    await tempFile.sync();
  } finally {
    await tempFile.close();
  }
  await renameDurably(path, tempPath);
}

/**
 * Renames `source` over `target`, both in one directory, then fsyncs
 * the directory, because the rename is only durable once the directory
 * entry reaches the disk.
 */
async function renameDurably(target: string, source: string): Promise<void> {
  assert(target !== source);
  assert(dirname(target) === dirname(source));
  await rename(source, target);
  if (process.platform === "win32") {
    // Windows cannot open a directory to fsync it, and NTFS journals
    // the rename itself.
  } else {
    const dir = await open(dirname(target), "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }
}

/**
 * The notice for the drafts in `left`, such as "1 draft here, 3
 * elsewhere", or `null` when there are none. The first count names the
 * drafts, so its number decides the noun.
 */
function describeDraftsLeft(left: DraftsLeft): string | null {
  const drafts = (count: number) => `${count} draft${count > 1 ? "s" : ""}`;
  const { hereCount, elsewhereCount } = left;
  if (hereCount > 0 && elsewhereCount > 0) {
    return `${drafts(hereCount)} here, ${elsewhereCount} elsewhere`;
  } else if (hereCount > 0) {
    return `${drafts(hereCount)} here`;
  } else if (elsewhereCount > 0) {
    return `${drafts(elsewhereCount)} elsewhere`;
  } else {
    return null;
  }
}

/**
 * Returns a function that runs each task it is given after all tasks
 * given before it, one at a time. The function returns the task's
 * result, or `undefined` when the task fails, after passing the error
 * to `onError`.
 */
function queue(onError: (error: unknown) => void): Enqueue {
  let tail: Promise<unknown> = Promise.resolve();
  return function enqueue<T>(task: () => Promise<T>): Promise<T | undefined> {
    const result = tail.then(task).catch((error) => {
      onError(error);
      return undefined;
    });
    tail = result;
    return result;
  };
}

/**
 * This pi's draft: the file it writes, the socket that marks the file
 * as in use, and the timer that saves the editor once typing pauses.
 *
 * Every write, delete and rename of the file runs through one queue,
 * one at a time and in order, so that a slow write can neither overtake
 * a later one nor bring back a draft that a submission deleted.
 */
class DraftKeeper {
  private readonly ownerId: string;
  private readonly server: Server | null;
  private readonly session: Session;
  private readonly editor: PromptEditor;
  private readonly path: string;
  private readonly enqueue: Enqueue;
  /**
   * The one save timer, pushed back by each key. Sending a prompt
   * cancels a pending save by clearing `isSavePending`, not by clearing
   * the timer.
   */
  private readonly timer: NodeJS.Timeout;
  /** The text on disk, or `""` when there is no draft file. */
  private savedText = "";
  /** Whether a key arrived since the last save started. */
  private isSavePending = false;
  private isClosed = false;

  private constructor(
    ownerId: string,
    /** The owner server, or `null` when listening failed. */
    server: Server | null,
    session: Session,
    editor: PromptEditor,
    notify: Notify,
  ) {
    this.ownerId = ownerId;
    this.server = server;
    this.session = session;
    this.editor = editor;
    this.path = draftPath(ownerId);
    this.enqueue = queue((error) => notify(errorMessage(error), "warning"));
    // The first run, before any key, finds no save pending.
    this.timer = setTimeout(() => {
      // Closing clears the timer before anything else can run.
      assert(!this.isClosed);
      if (this.isSavePending) {
        this.isSavePending = false;
        void this.save();
      }
    }, SAVE_DELAY_MS);
  }

  /**
   * Picks an owner ID and listens on its socket, before anything reads
   * drafts, so that other pi processes see this pi's draft as in use
   * from the start.
   *
   * When listening fails, the draft is kept all the same. The only cost
   * is that other pi processes cannot see that it is in use, so one of
   * them may take it while this pi runs. The text then appears in both,
   * and is never lost.
   */
  static async open(
    session: Session,
    editor: PromptEditor,
    notify: Notify,
  ): Promise<DraftKeeper> {
    await mkdir(draftDir(), { recursive: true });
    const ownerId = newOwnerId();
    let server: Server | null = null;
    try {
      server = await listen(ownerAddress(ownerId));
    } catch (error) {
      notify(
        `other pi processes cannot see that this draft is in use: `
          + errorMessage(error),
        "warning",
      );
    }
    return new DraftKeeper(ownerId, server, session, editor, notify);
  }

  /** Marks a save as pending and pushes the save timer back. */
  scheduleSave(): void {
    // Keys can still arrive while pi shuts this copy down, before it
    // removes the handler that calls this.
    if (!this.isClosed) {
      this.isSavePending = true;
      this.timer.refresh();
    }
  }

  /**
   * Takes the newest free draft of this session and, at startup, when
   * it took none, the newest one that a session without a file left in
   * this working directory. Returns how many free drafts stay where
   * they are.
   *
   * The newest draft wins each time a session is opened, so the others
   * come back only once it is sent or cleared.
   */
  async restore(isStartup: boolean): Promise<DraftsLeft> {
    const drafts = await freeDrafts(this.ownerId);
    const isOwn = (free: FreeDraft) => this.session.id !== null && free.draft.sessionId === this.session.id;
    const ownTaking = await this.takeNewest(drafts.filter(isOwn));
    if (!isStartup) {
      return { hereCount: ownTaking.remainingCount, elsewhereCount: 0 };
    }

    const adoptable: FreeDraft[] = [];
    let unadoptableCount = 0;
    for (const free of drafts.filter((free) => !isOwn(free))) {
      const sessionPath = free.draft.sessionPath;
      const isResumable = sessionPath !== null && (await fileExists(sessionPath));
      if (!isResumable && free.draft.workingDir === this.session.workingDir) {
        adoptable.push(free);
      } else {
        unadoptableCount += 1;
      }
    }
    // An editor that holds this session's draft, or other text, would
    // decline any other draft.
    const adoptTaking: DraftTaking = ownTaking.outcome === null
      ? await this.takeNewest(adoptable)
      : { outcome: null, remainingCount: adoptable.length };
    return {
      hereCount: ownTaking.remainingCount,
      elsewhereCount: unadoptableCount + adoptTaking.remainingCount,
    };
  }

  /**
   * Takes the newest of the free drafts `drafts`, and when another pi
   * takes it first, the next newest, until one is taken or declined. A
   * draft that the editor already shows comes first, whatever its age,
   * so that it is not left behind as a second copy.
   */
  private async takeNewest(drafts: FreeDraft[]): Promise<DraftTaking> {
    const shownText = this.editor.text();
    const isShown = (free: FreeDraft) => free.draft.text === shownText;
    const ordered = [...drafts].sort(
      (left, right) =>
        Number(isShown(right)) - Number(isShown(left))
        || right.draft.savedAtMs - left.draft.savedAtMs,
    );
    let goneCount = 0;
    for (const free of ordered) {
      const outcome = await this.take(free);
      if (outcome !== "gone") {
        const takenCount = outcome === "declined" ? 0 : 1;
        const remainingCount = drafts.length - goneCount - takenCount;
        assert(remainingCount >= 0);
        return { outcome, remainingCount };
      }
      goneCount += 1;
    }
    assert(goneCount === drafts.length);
    return { outcome: null, remainingCount: 0 };
  }

  /**
   * Makes the free draft `source` this pi's, by renaming its file to
   * this pi's draft, and puts its text in the editor when the editor is
   * empty. A draft that the editor already shows, as after `/reload`,
   * is taken without touching the editor, so that it is not left behind
   * as a second copy. Any other text in the editor leaves the draft
   * where it is.
   *
   * A rename is the only step that moves the file, so a failure leaves
   * it either there or here, never in both places or in neither, and of
   * two pi processes taking the same draft, only one can succeed. The
   * editor is checked and filled in the queued task, in one tick, so
   * that no key can land between the two. A key typed during the rename
   * edits the taken text, and its save waits in the queue until the
   * rename is done.
   */
  private async take(source: FreeDraft): Promise<DraftTakeOutcome> {
    assert(source.path !== this.path);
    // An empty draft would leave the editor empty and look not taken.
    assert(source.draft.text.length > 0);
    const outcome = await this.enqueue(async (): Promise<DraftTakeOutcome> => {
      if (this.isClosed) {
        return "declined";
      }
      const text = source.draft.text;
      const isShown = this.editor.text() === text;
      if (!isShown && this.editor.text().length > 0) {
        return "declined";
      }
      if (!isShown) {
        this.editor.setText(text);
      }
      try {
        await renameDurably(this.path, source.path);
      } catch (error) {
        // The draft stayed where it was, so the editor gives its copy
        // back, unless it was edited during the rename. An edited copy
        // is a new draft, which this pi's saves keep.
        if (!isShown && this.editor.text() === text) {
          this.editor.setText("");
        }
        if (errorCode(error) === "ENOENT") {
          // Another pi took it first.
          return "gone";
        }
        throw error;
      }
      // The file keeps the source's session and time until the next
      // save rewrites them.
      this.savedText = text;
      return isShown ? "matched" : "restored";
    });
    // A failed take, which the queue has reported, leaves the draft.
    return outcome ?? "declined";
  }

  /**
   * Saves whatever is in the editor, as it stands when the save runs,
   * after the saves before it.
   */
  private async save(): Promise<void> {
    await this.enqueue(async () => {
      const text = this.editor.text();
      if (text !== this.savedText) {
        if (text.length === 0) {
          await deleteIfExists(this.path);
        } else if (Buffer.byteLength(text, "utf8") <= DRAFT_BYTES_MAX) {
          const draft: Draft = {
            sessionId: this.session.id,
            sessionPath: this.session.path,
            workingDir: this.session.workingDir,
            text,
            savedAtMs: Date.now(),
          };
          await writeDraft(draft, this.path);
        } else {
          throw new Error("prompt too large to keep as a draft");
        }
        this.savedText = text;
      }
    });
  }

  /** Deletes the draft, once its prompt is sent. */
  async discard(): Promise<void> {
    // A pending save could read the editor before pi clears it, and
    // write the sent prompt back.
    this.isSavePending = false;
    await this.enqueue(async () => {
      await deleteIfExists(this.path);
      this.savedText = "";
    });
  }

  /**
   * Saves the editor one last time, then stops listening, which leaves
   * the draft free for the next pi that opens the session.
   */
  async close(): Promise<void> {
    assert(!this.isClosed);
    this.isClosed = true;
    clearTimeout(this.timer);
    this.isSavePending = false;
    // Saving even with no change pending clears a draft that holds a
    // command such as `/resume`, which emptied the editor when it was
    // submitted without passing through the `input` event.
    await this.save();
    if (this.server !== null) {
      await closeServer(this.server);
    }
  }
}

/**
 * Keeps this session's draft from its start to its shutdown: opens a
 * draft keeper and restores a draft when the session starts, deletes
 * the draft when a prompt is sent, and saves and frees it when the
 * session shuts down.
 */
export default function(pi: ExtensionAPI) {
  /**
   * This copy's draft keeper, as `session_start` opens it, or `null`
   * before then, outside the TUI, or when opening failed. The other
   * handlers wait for it, which orders them after the opening.
   */
  let opening: Promise<DraftKeeper | null> | null = null;
  let isShutDown = false;

  pi.on("session_start", async (event, ctx) => {
    // pi loads a fresh copy of this extension for every session, and
    // starts it once.
    assert(opening === null);
    assert(!isShutDown);
    // Raw terminal input reaches extensions only in the TUI.
    if (ctx.mode !== "tui") {
      return;
    }

    const notify: Notify = (message, level) => ctx.ui.notify(`${EXTENSION_NAME}: ${message}`, level);
    const editor: PromptEditor = {
      text: () => ctx.ui.getEditorText(),
      setText: (text) => ctx.ui.setEditorText(text),
    };
    // pi takes a resumed session's ID from its file unchecked, and a
    // file without one gives `undefined`. A draft records only an ID
    // that pi could have created, so that it can be read back.
    const sessionId: unknown = ctx.sessionManager.getSessionId();
    const sessionPath = ctx.sessionManager.getSessionFile();
    const session: Session = {
      id: SessionIdValidator.Check(sessionId) ? sessionId : null,
      path: sessionPath !== undefined && sessionPath !== "" ? sessionPath : null,
      workingDir: ctx.cwd,
    };

    opening = DraftKeeper.open(session, editor, notify).catch((error) => {
      notify(errorMessage(error), "warning");
      return null;
    });
    const keeper = await opening;
    if (keeper !== null) {
      // Keys are saved from here on, before any draft is read. The
      // handler runs before the editor applies the key, so the text is
      // read once typing pauses. pi removes the handler itself when it
      // replaces this copy of the extension.
      ctx.ui.onTerminalInput(() => {
        keeper.scheduleSave();
        return undefined;
      });

      // A restored draft shows itself in the editor, so the only notice
      // counts the drafts left behind, which the user can ask pi about.
      try {
        const left = await keeper.restore(event.reason === "startup");
        const notice = describeDraftsLeft(left);
        if (notice !== null && !isShutDown) {
          notify(notice, "info");
        }
      } catch (error) {
        // The draft is still kept, even though none was restored.
        notify(errorMessage(error), "warning");
      }
    }
  });

  pi.on("input", async (event) => {
    // pi replaces this copy of the extension after shutting it down.
    assert(!isShutDown);
    if (event.source === "interactive") {
      const keeper = await opening;
      if (keeper !== null) {
        await keeper.discard();
      }
    }
  });

  pi.on("session_shutdown", async () => {
    // pi shuts each copy of the extension down once.
    assert(!isShutDown);
    isShutDown = true;
    const keeper = await opening;
    if (keeper !== null) {
      await keeper.close();
    }
  });
}
