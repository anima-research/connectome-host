import * as agentFramework from '@animalabs/agent-framework';
import type { RecipeExternalContent } from './recipe-schema.js';

/** The recipe's `externalContent` as agent-framework's FrameworkConfig.externalContent. One that lacks the option
 *  (agent-framework#1084) ignores it, and the agent would read outside content unmarked, so the start stops. */
export function externalContentOption(recipe: { externalContent?: RecipeExternalContent }, framework: object = agentFramework): { externalContent?: object } {
  if (!recipe.externalContent) return {};
  if (!('ExternalContent' in framework)) {
    throw new Error('Recipe externalContent is set, but the installed agent-framework predates it (agent-framework#1084), so the agent ' +
      'would read outside content unmarked. Update agent-framework, or remove externalContent.');
  }
  const { exemptTags, hostLinePattern, ...servers } = recipe.externalContent;
  return {
    externalContent: {
      ...servers,
      ...(hostLinePattern ? { hostLinePattern: new RegExp(hostLinePattern, 'iu') } : {}),
      ...(exemptTags ? { exempt: (m: { serverId: string; tags?: string[] }) => m.tags?.some((tag) => exemptTags[m.serverId]?.includes(tag)) ?? false } : {}),
    },
  };
}
