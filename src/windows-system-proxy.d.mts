export interface WindowsProxyConfig {
  httpProxy?: string
  httpsProxy?: string
  noProxy?: string
}

export interface ResolveWindowsSystemProxyOptions {
  platform?: NodeJS.Platform | string
  queryRegistry?: () => string
}

export function parseWindowsProxyServer(raw: unknown): Pick<WindowsProxyConfig, 'httpProxy' | 'httpsProxy'>
export function parseWindowsProxyOverride(raw: unknown): string
export function parseWindowsProxyRegistryOutput(stdout: unknown): WindowsProxyConfig
export function hasExplicitProxyEnv(env?: Record<string, string | undefined>): boolean
export function resolveWindowsSystemProxyEnv(
  baseEnv?: Record<string, string | undefined>,
  options?: ResolveWindowsSystemProxyOptions,
): Record<string, string>
