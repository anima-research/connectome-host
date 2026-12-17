/** The recipe's `externalContent` as agent-framework's FrameworkConfig.externalContent. */
import type { FrameworkConfig } from '@animalabs/agent-framework';
import type { RecipeExternalContent } from './recipe-schema.js';

type Message = { authorId?: string; tags?: string[] };

export function externalContentOption(recipe: { externalContent?: RecipeExternalContent }): Pick<FrameworkConfig, 'externalContent'> {
  const e = recipe.externalContent;
  if (!e) return {};
  const { exemptTags, hostLinePattern, flood, ...rest } = e;
  const tags = new Set(exemptTags ?? []);
  const authors = new Set(flood?.exemptAuthors ?? []);
  const { exemptAuthors: _authors, ...floodLimits } = flood ?? {};
  return {
    externalContent: {
      ...rest,
      ...(hostLinePattern ? { hostLinePattern: new RegExp(hostLinePattern) } : {}),
      ...(tags.size > 0 ? { exempt: (m: Message) => m.tags?.some((t) => tags.has(t)) ?? false } : {}),
      ...(flood ? {
        flood: {
          ...floodLimits,
          ...(authors.size > 0 ? { exempt: (m: Message) => m.authorId !== undefined && authors.has(m.authorId) } : {}),
        },
      } : {}),
    },
  };
}

