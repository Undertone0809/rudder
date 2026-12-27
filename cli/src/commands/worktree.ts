import type { Command } from "commander";
import { worktreeCleanupCommand, worktreeEnvCommand } from "./worktree-cleanup.js";
import { worktreeInitCommand, worktreeMakeCommand } from "./worktree-init.js";
import { worktreeListCommand, worktreeMergeHistoryCommand } from "./worktree-merge.js";
import { registerWorktreeOptions } from "./worktree-register.js";

export * from "./worktree-cleanup.js";
export * from "./worktree-init.js";
export * from "./worktree-merge.js";

export function registerWorktreeCommands(program: Command): void {
  registerWorktreeOptions(program, {
    worktreeMakeCommand,
    worktreeInitCommand,
    worktreeEnvCommand,
    worktreeListCommand,
    worktreeMergeHistoryCommand,
    worktreeCleanupCommand,
  });
}
