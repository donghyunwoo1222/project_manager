import { existsSync } from 'node:fs';
import path from 'node:path';
import { mask } from './safety.js';

export const CODEX_MODELS = ['default'];
export const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

export function codexExecutable() {
  if (process.env.WORKPLACE_CODEX_BIN) return process.env.WORKPLACE_CODEX_BIN;
  if (process.platform !== 'win32') return 'codex';

  // Node cannot start the npm .cmd shim without a shell. Use its native binary if present.
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  const npm = process.env.APPDATA && arch && path.join(process.env.APPDATA, 'npm', 'node_modules', '@openai', 'codex',
    'node_modules', '@openai', `codex-win32-${process.arch}`, 'vendor', `${arch}-pc-windows-msvc`, 'bin', 'codex.exe');
  return npm && existsSync(npm) ? npm : 'codex.exe';
}

export function codexArgs({ writes, effort, resume }) {
  return ['-a', 'never', 'exec', '--json', '--ignore-user-config',
    '--disable', 'hooks', '--disable', 'plugins', '--disable', 'apps',
    '--sandbox', writes ? 'workspace-write' : 'read-only',
    ...(process.platform === 'win32' ? ['-c', 'features.prefer_mxc=true', '-c', 'windows.sandbox="elevated"'] : []),
    '-c', 'web_search="disabled"',
    '-c', 'sandbox_workspace_write.network_access=false', '-c', 'mcp_servers={}',
    '-c', 'shell_environment_policy.exclude=["OPENAI_API_KEY","ANTHROPIC_API_KEY","GH_TOKEN","GITHUB_TOKEN"]',
    '-c', `model_reasoning_effort="${effort}"`,
    ...(resume ? ['resume', resume] : []), '-'];
}

export function codexWriteDiagnostic(text) {
  const message = mask(text ?? '');
  const denied = /blocked by policy|denied by (?:the )?(?:sandbox|policy)|permission denied|access (?:is )?denied|os error 5|write outside (?:the )?workspace/i;
  const windowsSetup = /windows sandbox setup (?:failed|error)|sandbox setup (?:failed|error)|sandbox runner.*(?:missing|not found)/i;
  const installedCore = /registered Core launch requires an installed app|registered Core setup (?:has not completed|is not complete)/i;
  const provisioning = /app runtime provisioning service is unavailable/i;
  const lines = message.split(/\r?\n/);
  const line = lines.find((line) => provisioning.test(line) || installedCore.test(line) || windowsSetup.test(line))
    ?? lines.find((line) => denied.test(line));
  if (!line) return null;
  return {
    code: provisioning.test(line) ? 'windows-provisioning-unavailable'
      : installedCore.test(line) ? 'windows-core-required' : windowsSetup.test(line) ? 'windows-sandbox-setup' : 'workspace-write-denied',
    detail: line.trim().slice(0, 360),
    hint: provisioning.test(line) ? 'Codex 앱의 Windows 샌드박스 서비스를 사용할 수 없습니다. 앱에 Windows 설정 안내가 표시되면 안내를 완료한 뒤, 같은 작업 폴더를 열어 도구 실행을 확인하세요.'
      : installedCore.test(line) ? 'Windows에서 등록된 Codex 실행 환경을 시작하지 못했습니다. Codex 앱에 표시된 Windows 설정을 완료한 뒤, 이 작업 폴더를 앱에서 열어 도구 실행이 되는지 확인하세요.'
      : '실행 상세에서 작업 폴더 경로와 Windows 샌드박스 상태를 확인한 뒤, 같은 승인된 작업 폴더에서 재시도하세요.',
  };
}

export function readCodexEvent(run, event) {
  if (event.type === 'thread.started') {
    run.sessionId = event.thread_id ?? null;
    if (typeof event.model === 'string') run.actualModel = event.model;
  } else if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
    run.result = mask(event.item.text);
    run.events.push({ t: 'text', text: run.result });
  } else if (event.type === 'item.started' && event.item?.type === 'command_execution') {
    run.events.push({ t: 'tool', text: mask(String(event.item.command ?? '명령 실행')).slice(0, 300) });
  } else if (event.type === 'item.completed' && (event.item?.type === 'command_execution' || event.item?.type === 'file_change')
    && (event.item.status === 'failed' || Number(event.item.exit_code) > 0)) {
    const detected = codexWriteDiagnostic([event.item.aggregated_output, event.item.error?.message].filter(Boolean).join('\n'));
    if (detected) run.writeDiagnostic = detected;
  } else if (event.type === 'turn.completed') {
    if (typeof event.model === 'string') run.actualModel = event.model;
    if (event.usage) run.usage = event.usage;
  } else if (event.type === 'turn.failed' || event.type === 'error') {
    const message = mask(event.error?.message ?? event.message ?? 'Codex 실행 오류');
    run.events.push({ t: 'warn', text: message });
    if (event.type === 'turn.failed') {
      run.isError = true;
      run.error = message;
    }
  }
}
