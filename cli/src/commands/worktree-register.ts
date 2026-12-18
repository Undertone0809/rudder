import type { Command } from "commander";
import { worktreeCleanupCommand, worktreeEnvCommand } from "./worktree-cleanup.js";
import { worktreeInitCommand, worktreeMakeCommand } from "./worktree-init.js";
import { worktreeListCommand, worktreeMergeHistoryCommand } from "./worktree-merge.js";
import { registerWorktreeOptions } from "./worktree-options.js";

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
