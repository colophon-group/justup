import { useEffect, useState } from "react";
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
import { searchExamples } from "./examples.ts";
import { initialTyping, shownText, stepTyping } from "./typingSchedule.ts";
export function TypingExample({
  enabled,
  reducedMotion,
}: {
  enabled: boolean;
  reducedMotion: boolean;
}) {
  const { locale } = useInterfaceLocale();
  const prompts = searchExamples[locale];
  const [state, setState] = useState(initialTyping);
  const [visible, setVisible] = useState(true);
  useEffect(() => { setState(initialTyping); }, [locale]);
  useEffect(() => {
    if (!enabled || reducedMotion || !visible) return;
    const timer = setTimeout(() => setState(current => stepTyping(current, prompts)), state.delay);
    return () => clearTimeout(timer);
  }, [enabled, reducedMotion, visible, state, prompts]);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return (
    <span
      className={`query-typing-example${reducedMotion ? " is-static" : ""}`}
      id="query-typing-example"
      aria-hidden="true"
      hidden={!enabled || !visible}
    >
      {reducedMotion ? prompts[state.index] : shownText(state, prompts)}
    </span>
  );
}
