-- 成功子任务的旧传输错误已不再适用，升级时清理历史残留。
UPDATE code_subagent_runs
   SET error_reason = NULL
 WHERE status = 'done' AND error_reason IS NOT NULL;
