/**
 * The recipe's `externalContent` as agent-framework's
 * FrameworkConfig.externalContent (agent-framework#1084): the recipe's
 * lists become the framework's exemption functions, and its pattern string
 * a RegExp.
 */
import type { RecipeExternalContent } from './recipe.js';

export interface ExternalContentMessage {
  serverId: string;
  where: string;
  authorId?: string;
  authorName?: string;
  tags?: string[];
}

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
      ...(tags.size > 0 ? { exempt: (m: ExternalContentMessage) => m.tags?.some((t) => tags.has(t)) ?? false } : {}),
      ...(flood ? {
        flood: {
          ...floodLimits,
          ...(authors.size > 0 ? { exempt: (m: ExternalContentMessage) => m.authorId !== undefined && authors.has(m.authorId) } : {}),
        },
      } : {}),
    },
  };
}

/**
 * Why a start must stop, if the recipe asks for externalContent and the
 * installed agent-framework predates it (it would ignore the key, and the
 * agent would read outside content unmarked); else undefined.
 */
export function externalContentUnsupported(recipe: { externalContent?: RecipeExternalContent }, framework: object): string | undefined {
  if (!recipe.externalContent || 'ExternalContent' in framework) return undefined;
  return 'Recipe externalContent needs an agent-framework with FrameworkConfig.externalContent (agent-framework#1084); ' +
    'the installed one has none, so the agent would read outside content unmarked. Update agent-framework, or remove externalContent.';
}
