// Pacing of the decorative typing example: type, hold, erase, then move to the next prompt.
export const typingTiming = { type: 24, space: 16, punctuation: 90, erase: 13, hold: 3200, between: 350, next: 100 } as const;

export interface TypingState {
  index: number;
  /** Characters (code points) of the current prompt that are shown. */
  position: number;
  phase: "typing" | "holding" | "erasing" | "next";
  /** Milliseconds to wait before the next step. */
  delay: number;
}

export const initialTyping: TypingState = { index: 0, position: 0, phase: "typing", delay: typingTiming.between };

/** Long prompts stay on screen a little longer, up to three more seconds. */
export const holdDelay = (length: number): number =>
  typingTiming.hold + Math.min(3000, Math.max(0, length - 70) * 22);

export function stepTyping(state: TypingState, prompts: readonly string[]): TypingState {
  const characters = Array.from(prompts[state.index] ?? "");
  switch (state.phase) {
    case "typing": {
      const position = Math.min(state.position + 1, characters.length);
      if (position === characters.length) return { ...state, position, phase: "holding", delay: holdDelay(characters.length) };
      const typed = characters[position - 1] ?? "";
      const delay = /[.,;:]/u.test(typed) ? typingTiming.punctuation : typed === " " ? typingTiming.space : typingTiming.type;
      return { ...state, position, delay };
    }
    case "holding":
      return { ...state, phase: "erasing", delay: typingTiming.erase };
    case "erasing": {
      const position = Math.max(0, state.position - 1);
      return position
        ? { ...state, position, delay: typingTiming.erase }
        : { ...state, position, phase: "next", delay: typingTiming.between };
    }
    case "next":
      return { index: (state.index + 1) % Math.max(1, prompts.length), position: 0, phase: "typing", delay: typingTiming.next };
  }
}

export const shownText = (state: TypingState, prompts: readonly string[]): string =>
  Array.from(prompts[state.index] ?? "").slice(0, state.position).join("");
