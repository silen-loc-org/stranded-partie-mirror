// Idea Board's message formats on top of the relay. The first payload byte is the type.
//
// Persisted (room history, replayed to late joiners): IDEA, REMOVE, VOTE.
// Ephemeral (live only): TYPING.
// Persisted events carry uids and names because peer ids do not survive reconnects.

import { Reader, Writer } from "../../bin";

export const enum Msg {
  Idea = 1,
  Remove = 2,
  Typing = 3,
  Vote = 4,
}

/** Longest idea, in characters. Keeps every note readable at one size. */
export const MAX_IDEA = 280;

/** Paper colours a note can have; the wire carries the index. */
export const PAPERS = ["#f6e7a1", "#f4c6b4", "#c9e4c5", "#bfd8ef", "#e3cff0", "#f3efe6"] as const;

export interface IdeaMsg {
  /** Random id chosen by the author; REMOVE refers to it. */
  id: string;
  uid: string;
  name: string;
  text: string;
  paper: number;
}

export interface RemoveMsg {
  id: string;
  uid: string;
}

/** An upvote on an idea, or taking one back (`up` false). One vote per uid per idea. */
export interface VoteMsg {
  id: string;
  uid: string;
  /** The voter's name at the time, so exports can say who liked what. */
  name: string;
  up: boolean;
}

export interface TypingMsg {
  uid: string;
  name: string;
}

export type Decoded = { type: Msg.Idea; m: IdeaMsg } | { type: Msg.Remove; m: RemoveMsg } | { type: Msg.Typing; m: TypingMsg } | { type: Msg.Vote; m: VoteMsg };

export function encodeIdea(i: IdeaMsg): Uint8Array {
  return new Writer(128).u8(Msg.Idea).str(i.id).str(i.uid).str(i.name).str(i.text).u8(i.paper).bytes();
}

export function encodeRemove(r: RemoveMsg): Uint8Array {
  return new Writer(64).u8(Msg.Remove).str(r.id).str(r.uid).bytes();
}

export function encodeVote(v: VoteMsg): Uint8Array {
  return new Writer(64).u8(Msg.Vote).str(v.id).str(v.uid).str(v.name).u8(v.up ? 1 : 0).bytes();
}

export function encodeTyping(t: TypingMsg): Uint8Array {
  return new Writer(64).u8(Msg.Typing).str(t.uid).str(t.name).bytes();
}

export function decode(data: Uint8Array): Decoded | null {
  try {
    const r = new Reader(data);
    switch (r.u8()) {
      case Msg.Idea: {
        const m = { id: r.str(), uid: r.str(), name: r.str(), text: r.str(), paper: r.u8() };
        // Clamp whatever arrives: other clients are not trusted to follow the limits.
        m.text = Array.from(m.text.trim()).slice(0, MAX_IDEA).join("");
        m.name = m.name.slice(0, 24);
        m.paper %= PAPERS.length;
        return m.id && m.text ? { type: Msg.Idea, m } : null;
      }
      case Msg.Remove:
        return { type: Msg.Remove, m: { id: r.str(), uid: r.str() } };
      case Msg.Vote: {
        const m = { id: r.str(), uid: r.str(), name: r.str().slice(0, 24), up: r.u8() === 1 };
        return m.id && m.uid ? { type: Msg.Vote, m } : null;
      }
      case Msg.Typing:
        return { type: Msg.Typing, m: { uid: r.str(), name: r.str().slice(0, 24) } };
    }
  } catch {
    // Malformed payload: ignore.
  }
  return null;
}
