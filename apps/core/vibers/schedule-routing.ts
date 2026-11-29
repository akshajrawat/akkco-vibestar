export const asksAboutMonitoring = (content: string) =>
  /\b(?:what\b[^?!\n]*\b(?:are|were) you (?:watching|monitoring|tracking)|how can you (?:watch|monitor|track))\b/i.test(
    content,
  );

export const requiresGitHub = (content: string) =>
  /\bgithub\b|\bpull requests?\b|\bPRs?\b(?![-\w])/i.test(content);

// Route likely schedule requests to the typed interpreter. The text alone grants no operation.
export const mayManageSchedule = (content: string, hasSchedules: boolean) =>
  (hasSchedules &&
    /^(?:(?:can|could|would) you )?(?:please )?(?:cancel|pause|resume|remove|stop|edit|rename|move|change|update)\s/i.test(
      content,
    )) ||
  /\b(?:schedul\w*|shedul\w*|remind\w*|watch\w*|monitor\w*|recurr\w*|repeat\w*|poll\w*|track\w*|daily|weekly|monthly|hourly|nightly|tomorrow|every|each|whenever|periodically|regularly|\w+days|standup|reschedul\w*)\b/i.test(
    content,
  ) ||
  /\b(?:keep an eye|keep tabs|check back|(?:cancel|pause|resume|remove|stop) (?:the |my )?(?:it|that)\b|let me know when|tell me when|in \d+ (?:minutes?|hours?|days?)|at \d{1,2}(?::\d{2}|\s*[ap]m))\b/i.test(
    content,
  );
