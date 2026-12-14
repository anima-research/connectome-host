/** The recipe's `externalContent` as agent-framework's FrameworkConfig.externalContent. */
import type { RecipeExternalContent } from './recipe-schema.js';

type Message = { authorId?: string; tags?: string[] };

export function externalContentOption(recipe: { externalContent?: RecipeExternalContent }): { externalContent?: object } {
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

/** An older agent-framework ignores the key, so the agent would read outside content unmarked. */
export function externalContentUnsupported(recipe: { externalContent?: RecipeExternalContent }, framework: object): string | undefined {
  if (!recipe.externalContent || 'ExternalContent' in framework) return undefined;
  return 'Recipe externalContent needs an agent-framework with FrameworkConfig.externalContent (agent-framework#1084); ' +
    'the installed one has none, so the agent would read outside content unmarked. Update agent-framework, or remove externalContent.';
}
