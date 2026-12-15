import { describe, test, expect } from 'bun:test';
import { recipeAgentConfigs } from './recipe-agent-configs.js';

const DENIED = ['observers--grant', 'identity--accept_invite'];

describe('agent.denyTools', () => {
  test('reaches the resident, a spawn and a fork', async () => {
    for (const config of Object.values(await recipeAgentConfigs({ denyTools: DENIED }))) expect(config.denyToolsAtDispatch).toEqual(DENIED);
  });

  test('is unset where the recipe leaves it out, and refused where it is no list', async () => {
    for (const config of Object.values(await recipeAgentConfigs({}))) expect(config.denyToolsAtDispatch).toBeUndefined();
    await expect(recipeAgentConfigs({ denyTools: 'observers--grant' })).rejects.toThrow(/denyTools/);
  });
});
