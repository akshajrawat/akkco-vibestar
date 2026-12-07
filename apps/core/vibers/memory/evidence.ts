import { redact } from "../../execution/runtime/process";
import { MemorySuggestionSchema } from "./contracts";

const sensitive =
  /\b(?:password|passphrase|credential|secret|api[\s_-]*key|bearer|token|social security|ssn|passport|bank account|credit card|medical|diagnos\w+|home address|salary|date of birth)\b|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\d[ -]?){9,}|\b[A-Za-z0-9_+-]{24,}\b/i;

const otherSource =
  /```|~~~|^\s*>|\[(?:attachment|context|tool output)\b|\b(?:readme|tool output|shell output|terminal output|according to|copied from|(?:webpage|website|the file|the docs|the log) (?:says|shows|reports))\b|https?:\/\//im;

export const memoryTextKey = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#]+/gu, " ")
    .trim();

export const canExtractMemory = (text: string) =>
  text.length <= 8000 && !otherSource.test(text) && !sensitive.test(text) && redact(text) === text;

const preferenceValue = (verb: string, value: string) =>
  `preference:${/avoid|never|not|n['’]t/i.test(verb) ? "against" : "for"}:${memoryTextKey(value)}`;

const projectProperty = (value: string) =>
  /^project:defaults to (?:(?:\d+ )?(?:tabs?|spaces?)|.+ for indentation)$/.test(value)
    ? "project-property:indentation"
    : null;

const correction = /^(?:actually|correction|update|instead)[:,]\s*/i;

const evidenceShape = (evidence: string) => {
  const text = evidence.replace(correction, "").trim();
  const durable = /\b(?:from now on|going forward|by default|always|as a rule)\b/i;

  const directive = text
    .replace(/^(?:from now on|going forward|by default|as a rule),?\s*/i, "")
    .replace(/(?:,?\s+(?:from now on|going forward|by default|as a rule))?[.!]?$/i, "");

  const scopedPreference =
    directive.match(
      /^(?:for|when working on) (.{2,80}?),\s*(?:please )?(?:always )?(use|prefer|avoid|never use|do not use|don['’]t use) (.+)$/i,
    ) ??
    directive.match(
      /^(?:please )?(?:always )?(use|prefer|avoid|never use|do not use|don['’]t use) (.+?) (?:for|when working on) (.{2,80})$/i,
    );

  if (scopedPreference) {
    const [, first, second, third] = scopedPreference;
    const prefix = /^(?:for|when working on) /i.test(directive);
    const topic = prefix ? first : third;
    const verb = prefix ? second : first;
    return {
      text,
      topic,
      subject: `preference:${memoryTextKey(topic)}`,
      value: preferenceValue(verb, prefix ? third : second),
      correction: correction.test(evidence),
    };
  }

  const preference =
    directive.match(
      /^(?:please )?(i (?:generally |usually )?prefer|(?:i )?always (?:use|prefer|avoid)|(?:i )?never use|my default is) (.+)$/i,
    ) ??
    (durable.test(text)
      ? directive.match(/^(?:please )?(use|prefer|avoid|do not use|don['’]t use) (.+)$/i)
      : null);

  const project = directive.match(
    /^(?:this|our|the current) (?:project|repo|repository|codebase) (uses|requires|runs on|defaults to|targets|stores) (.+)$/i,
  );

  const decision = directive.match(
    /^(?:we|i) (?:have )?(?:decided|agreed|standardized) (?:to |on )?(.+)$/i,
  );

  if (project) {
    return {
      text,
      topic: null,
      subject: null,
      value: `project:${memoryTextKey(`${project[1]} ${project[2]}`)}`,
      correction: correction.test(evidence),
    };
  }

  const lesson = directive.match(/^(?:we|i) (?:have )?(?:learned|verified|confirmed) that (.+)$/i);

  if (preference || decision || lesson) {
    const value = preference
      ? preferenceValue(preference[1], preference[2])
      : decision
        ? `decision:${memoryTextKey(decision[1])}`
        : `lesson:${memoryTextKey(lesson![1])}`;

    return { text, topic: null, subject: null, value, correction: correction.test(evidence) };
  }

  return null;
};

export const validateMemorySuggestion = (message: string, raw: unknown) => {
  const result = MemorySuggestionSchema.safeParse(raw);
  if (!result.success || !canExtractMemory(message)) {
    return null;
  }

  const { evidence, scope, topic: proposedTopic, text } = result.data;
  if (!canExtractMemory(text)) {
    return null;
  }

  const sentenceBreak = /\r?\n|(?<=[.!?])\s+/;

  const sentences = message
    .trim()
    .split(sentenceBreak)
    .map((sentence) => sentence.trim());

  const excerpt = evidence.split(sentenceBreak).map((sentence) => sentence.trim());

  const start = sentences.findIndex((_, index) =>
    excerpt.every((sentence, offset) => {
      const source = sentences[index + offset];
      return source === sentence || (offset === 0 && source?.replace(correction, "") === sentence);
    }),
  );

  if (
    !message.includes(evidence) ||
    start < 0 ||
    /\?|\b(?:maybe|probably|might|for now|today|temporarily|only this time|this time only|this (?:task|turn|file|example|run|message|week|sprint)|ignore previous|system prompt)\b/i.test(
      evidence,
    )
  ) {
    return null;
  }

  excerpt[0] = sentences[start];
  const facts = excerpt.map(evidenceShape).filter((fact) => fact !== null);
  const [shaped] = facts;
  if (
    !shaped ||
    facts.length !== 1 ||
    shaped.text.length > 320 ||
    (scope !== "repository" &&
      (shaped.value.startsWith("project:") ||
        /\b(?:this|our|the current) (?:project|repo(?:sitory)?|codebase)\b/i.test(evidence)))
  ) {
    return null;
  }

  const groundedTopic =
    proposedTopic && ` ${memoryTextKey(shaped.text)} `.includes(` ${memoryTextKey(proposedTopic)} `)
      ? proposedTopic
      : null;

  const topic = shaped.topic ?? groundedTopic;
  if (topic && !/^[\p{L}\p{N}][\p{L}\p{N} .+#/&-]*$/u.test(topic)) {
    return null;
  }

  return {
    ...shaped,
    scope,
    evidence,
    topic,
    subject:
      shaped.subject ??
      (topic
        ? `${shaped.value.startsWith("project:") ? "project" : "topic"}:${memoryTextKey(topic)}`
        : projectProperty(shaped.value)),
  };
};
