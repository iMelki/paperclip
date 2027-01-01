import type { Plugin } from "vitest/config";

export declare function addPauseAllowance(code: string, program: unknown, allowanceMs: number): string;
export declare function pauseTolerantLimits(env?: Record<string, string | undefined>): Plugin[];
