/** Narrow an indexed or optional test value, throwing a clear error if undefined. */
export const defined = <T>(value: T | undefined, label = "value"): T => {
  if (value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }

  return value;
};
