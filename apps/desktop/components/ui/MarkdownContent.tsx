import {
  isValidElement,
  useEffect,
  useState,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from "react";
import Markdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Copy, Check } from "lucide-react";

import { highlightCode } from "../../lib/highlight";
import { Button } from "./button";

const CodeBlock = ({ children }: ComponentProps<"pre">) => {
  const codeElement = isValidElement<{
    children?: ReactNode;
    className?: string;
  }>(children)
    ? children
    : undefined;

  const code = typeof codeElement?.props.children === "string" ? codeElement.props.children : "";
  const language = codeElement?.props.className?.match(/language-([\w+-]+)/)?.[1] || "text";

  const extension =
    new Map([
      ["javascript", "js"],
      ["typescript", "ts"],
      ["python", "py"],
      ["shell", "sh"],
    ]).get(language) || language;

  const [feedback, setFeedback] = useState("");

  useEffect(() => {
    if (feedback !== "Copied") {
      return;
    }

    const timer = setTimeout(() => setFeedback(""), 1600);
    return () => clearTimeout(timer);
  }, [feedback]);

  return (
    <div className="code-block mx-0 my-3 border border-border-default">
      <div className="flex items-center justify-between px-2.5 py-[5px] font-mono text-[11px] text-ink-muted border-b border-b-border-subtle">
        <span>{language}</span>
        <Button
          size="sm"
          variant="ghost"
          aria-label={feedback === "Copied" ? "Code copied" : "Copy code"}
          disabled={!code}
          onClick={() => {
            void navigator.clipboard
              .writeText(code)
              .then(() => setFeedback("Copied"))
              .catch(() => setFeedback("Copy unavailable"));
          }}
        >
          {feedback === "Copied" ? <Check size={12} /> : <Copy size={12} />}
          {feedback || "Copy"}
        </Button>
      </div>

      <pre>
        <code>
          {code && code.length <= 24000
            ? code.split("\n").map((line, index, lines) => (
                <span key={index}>
                  {highlightCode(line, `snippet.${extension}`).map((token, part) => (
                    <span key={part} className={`syntax-${token.kind}`}>
                      {token.text}
                    </span>
                  ))}
                  {index < lines.length - 1 ? "\n" : ""}
                </span>
              ))
            : code || children}
        </code>
      </pre>
      {feedback === "Copy unavailable" && <small role="status">Copy unavailable</small>}
    </div>
  );
};

export const MarkdownContent = ({
  text,
  MentionLink,
}: {
  text: string;
  /** Renders every link and enables mention URLs. Keep its identity stable across renders. */
  MentionLink?: ComponentType<ComponentProps<"a">>;
}) => (
  <Markdown
    remarkPlugins={[remarkGfm]}
    components={MentionLink ? { pre: CodeBlock, a: MentionLink } : { pre: CodeBlock }}
    urlTransform={
      MentionLink
        ? (url, key) =>
            key === "href" && /^mention:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(url)
              ? url
              : defaultUrlTransform(url)
        : undefined
    }
  >
    {text}
  </Markdown>
);
