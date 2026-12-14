import { FileSearch } from "lucide-react";

type ActivityData = Record<string, unknown>;

const LookupDetails = ({ data }: { data: ActivityData }) => {
  const count = typeof data.count === "number" ? data.count : 0;

  return (
    <li>
      <p>
        Chat history · {count} {count === 1 ? "result" : "results"}
      </p>
      {typeof data.query === "string" && <p className="wrap-anywhere">{data.query}</p>}
      {typeof data.offset === "number" && data.offset > 0 && (
        <p>Continued from result {data.offset + 1}</p>
      )}
      {typeof data.item_id === "string" && (
        <p>
          Message <code>{data.item_id}</code>
        </p>
      )}
    </li>
  );
};

/** One quiet line per turn that counts chat history lookups, with their details on demand. */
export const ContextTrail = ({
  lookups,
}: {
  lookups: { key: string | number; data: ActivityData }[];
}) =>
  lookups.length > 0 && (
    <details className="context-trail my-1 text-ink-muted text-[12px]">
      <summary className="inline-flex items-center gap-3 list-none cursor-pointer py-[3px]">
        <span className="context-trail-lookups inline-flex items-center gap-1">
          <FileSearch size={13} aria-hidden="true" />
          <span>
            {lookups.length} {lookups.length === 1 ? "lookup" : "lookups"}
          </span>
        </span>
      </summary>
      <ul className="mt-1 ml-1 space-y-2 border-l border-l-border-default px-3 py-1.5">
        {lookups.map(({ key, data }) => (
          <LookupDetails key={key} data={data} />
        ))}
      </ul>
    </details>
  );
