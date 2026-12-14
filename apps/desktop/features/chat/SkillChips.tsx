import { Box, X } from "lucide-react";
import { chatSkillId } from "../../../core/tools/skills/contracts";

export const splitSkillReferences = (content: string) => {
  const skills = new Set<string>();
  let text = content;
  while (text.startsWith("/skill:")) {
    const [token] = text.split(/\s/, 1);
    if (!token) {
      break;
    }

    const skill = token.slice("/skill:".length);
    if (!chatSkillId.test(skill)) {
      break;
    }

    skills.add(skill);
    text = text.slice(token.length).trimStart();
  }

  return { text, skills: [...skills] };
};

export const SkillChips = ({
  skills,
  onRemove,
  disabled,
}: {
  skills: string[];
  onRemove?: (id: string) => void;
  disabled?: boolean;
}) =>
  skills.length > 0 && (
    <div
      className="composer-skill-chips flex flex-wrap gap-1.5"
      role="group"
      aria-label={onRemove ? "Selected skills" : "Skills used"}
    >
      {skills.map((skill) => {
        const name = skill.split(":").at(-1);

        return (
          <span className="composer-skill-chip" key={skill}>
            <Box size={13} aria-hidden="true" />
            {name}
            {onRemove && (
              <button
                type="button"
                aria-label={`Remove skill ${name}`}
                disabled={disabled}
                onClick={() => onRemove(skill)}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </span>
        );
      })}
    </div>
  );
