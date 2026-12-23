import { join } from 'node:path';
import { NoticesModule } from '../src/modules/notices-module.ts';

export const HOME_DIRECTORY = 'home';
export const HOME_SERVER = 'chat-ops';

export const homeNotices = (dataDir: string): NoticesModule => new NoticesModule({
  agentName: 'fixture',
  home: {
    connector: 'zulip', logicalAgent: 'pilot', serverId: HOME_SERVER, toolPrefix: `mcpl--${HOME_SERVER}`,
    declaredRealm: 'https://example.invalid', stream: 'private-ops', statusTopic: 'agent status', incidentsTopic: 'agent incidents',
    trustMode: 'operator-attested-unverified', selfEchoPreflight: 'operator-attested',
  },
  homeRuntime: { directory: join(dataDir, HOME_DIRECTORY), instanceId: 'idle-stop', sendTimeoutMs: 15_000 },
});
