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
import { Copy, Check, WrapText } from "lucide-react";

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
  const [wrap, setWrap] = useState(false);

  useEffect(() => {
    if (feedback !== "Copied") {
      return;
    }

    const timer = setTimeout(() => setFeedback(""), 1600);
    return () => clearTimeout(timer);
  }, [feedback]);

  return (
    <div className="code-block" data-wrap={wrap}>
      <div className="code-block-toolbar">
        <span>{language}</span>
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            aria-label="Wrap code lines"
            aria-pressed={wrap}
            title="Wrap code lines"
            onClick={() => setWrap((value) => !value)}
          >
            <WrapText size={14} aria-hidden />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label={feedback === "Copied" ? "Code copied" : "Copy code"}
            title="Copy code"
            disabled={!code}
            onClick={() => {
              void navigator.clipboard
                .writeText(code)
                .then(() => setFeedback("Copied"))
                .catch(() => setFeedback("Copy unavailable"));
            }}
          >
            {feedback === "Copied" ? (
              <Check size={14} aria-hidden />
            ) : (
              <Copy size={14} aria-hidden />
            )}
          </Button>
        </div>
      </div>
      <pre tabIndex={0} aria-label={`${language} code`}>
        {codeElement ? (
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
              : code || codeElement.props.children}
          </code>
        ) : (
          children
        )}
      </pre>
      {feedback && (
        <span className="sr-only" role="status">
          {feedback}
        </span>
      )}
      {feedback === "Copy unavailable" && (
        <small className="block px-3 pb-2">Copy unavailable</small>
      )}
    </div>
  );
};

const TableBlock = ({ children }: ComponentProps<"table">) => (
  <div className="markdown-table" role="region" aria-label="Scrollable table" tabIndex={0}>
    <table>{children}</table>
  </div>
);

const markdownComponents = { pre: CodeBlock, table: TableBlock };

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
    components={MentionLink ? { ...markdownComponents, a: MentionLink } : markdownComponents}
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
