# Posts and threads

An entry is a post: the current truth about one thing, which `set` rewrites. Each entry can also have a thread of replies, its talk page. A reply never changes the post. It records something about it: that someone checked it, that the code moved, that a question is open.

```bash
rvr reply arch.auth --type question "Do refresh tokens survive a Redis failover?"
rvr reply arch.auth --type verified --commit 1a2b3c4 "Still true after the session refactor."
rvr get arch.auth
```

```text
arch.auth: Sessions are JWTs signed in src/auth/token.ts; refresh tokens live in
           Redis, never in the JWT.

Replies (2):
- 2026-12-03 17:54Z ada-b5fc (question): Do refresh tokens survive a Redis failover?
- 2026-12-03 18:02Z ada-b5fc (verified 1a2b3c4): Still true after the session refactor.
```

## Why replies exist

A committed store is shared. If two people rewrite the same entry on two branches, git conflicts on that entry's file. Most of what sessions want to say about an entry is not a new version of it, though: it is a note beside it. Each reply is a file of its own in `.reverie/_replies/`, with a unique name, so two clones adding replies never conflict.

Replies also keep the post short. The post stays the answer; the thread holds the history of how it got there, until someone [folds it in](#folding-a-thread).

## Reply types

| Type | Use it for |
|---|---|
| `note` | The default: anything worth saying about the entry. |
| `verified` | The post was checked and still holds, at the commit named by `--commit`. A new `verified` reply removes the older ones on its thread: only the newest matters. |
| `changed` | The code changed in a way the post doesn't say yet. |
| `question` | Something nobody has answered. Open questions are listed on the front page. |

## Who wrote a reply

Every reply carries its writer as a handle: a short name and four hex digits derived from an identity, such as `ada-b5fc` for `ada@example.com`. The identity is `RVR_COMMITTER` if set, else git's `user.email` for the store, else the `committer` setting. Only the handle is stored, so a committed store never publishes an email address. With no identity at all, the writer is `unknown` and `rvr` warns.

## What loads when

Replies do not load at session start. The [front page](front-page.md) tags each entry that has a thread, `(2 replies, last 2026-12-03 by ada-b5fc)`, and an agent opens the thread with `rvr get <key>` when the post matters to its task. Two exceptions:

- **Open questions.** A thread whose newest replies are questions is listed under `Open questions:` on the front page, until another kind of reply answers it, the thread is folded, or 14 days pass.
- **The handoff.** Notes on `context.next_session` lead the front page (next section).

## The handoff

`context.next_session` is where a session leaves word for the next one: what is half done, where to start. Write it as a note:

```bash
rvr reply context.next_session "Auth refactor half done: token.ts moved, middleware not yet. Start at src/auth/middleware.ts."
```

The front page opens with the newest of the post and the notes:

```text
→ Handoff from previous session (just now, by ada-b5fc):
  Auth refactor half done: token.ts moved, middleware not yet. Start at src/auth/middleware.ts.
```

A handoff dated more than 5 minutes ahead, from a clock that runs fast or a file a clone shipped, leads only when every one is, the nearest first, marked `dated in the future`; otherwise it is listed under the others, after the dated ones.

Each writer's new note removes their own older one, so the thread holds one current note per person, and two people handing off on two branches never conflict. A note `rvr resolve` kept from the side you did not choose stays, and leads only when no other handoff can. `rvr set context.next_session` still works; it rewrites the shared post and warns.

## Folding a thread

When the replies have settled, rewrite the post to take in what they settled and fold:

```bash
rvr set arch.auth "Sessions are JWTs signed in src/auth/token.ts; refresh tokens live in Redis (survive failover via AOF, checked 2026-12)." --fold
```

`--fold` writes the post and deletes the thread. The front page marks a thread `fold due` at five replies, or at any `changed` reply on a pinned entry, and `rvr stale` lists the threads due. The handoff thread is never due.

## A thread follows its post

`rename` moves the thread, `rm` deletes it, `copy` leaves it behind, `data reset entries` deletes every thread, and `data export entries` or `all` carries the threads along. A thread left without its entry (by a merge, or by an older `rvr`) fails `rvr lint` until `rvr rm <key>` removes it.

Reply text is stored as written: it is never interpolated, and `rvr run` never reaches it.

The [schema guide](../schema-guide.md#_replies--threads) covers the file layout, and [Sharing a store through git](git.md) covers `rvr resolve`, which keeps the losing side of a conflict as a note.
