import { useState } from 'react';

export interface QueuedTaskItem {
  readonly taskId: string;
  readonly state: string;
  readonly text: string;
  readonly notice?: string;
  readonly busy?: boolean;
  readonly mode?: string;
}

export interface TaskQueueActions {
  readonly onSteer: (taskId: string) => Promise<unknown> | unknown;
  readonly onEdit: (taskId: string) => Promise<unknown> | unknown;
  readonly onCancel: (taskId: string) => Promise<unknown> | unknown;
}

export interface TaskQueueSnapshot {
  readonly items: readonly QueuedTaskItem[];
  readonly actions: TaskQueueActions;
}

export function TaskQueueBar({ snapshot }: { readonly snapshot: TaskQueueSnapshot }) {
  const [pendingActionId, setPendingActionId] = useState<string | null>(null);

  const runAction = async (taskId: string, fn: (id: string) => Promise<unknown> | unknown) => {
    setPendingActionId(taskId);
    try {
      await fn(taskId);
    } finally {
      setPendingActionId((cur) => (cur === taskId ? null : cur));
    }
  };

  return (
    <>
      {snapshot.items.map((row) => {
        const disabled = row.busy === true || pendingActionId === row.taskId;
        const badgeText =
          row.mode === 'steer' ? '待插话' : row.state === 'queued' ? '排队中' : '运行中';

        return (
          <article
            key={row.taskId}
            className="queued-task"
            data-queued-task={row.taskId}
            data-react-task-card="true"
            aria-label={`排队任务 ${row.text}`}
          >
            <strong>{badgeText}</strong>
            <p className="queued-task-text">{row.text}</p>
            {row.notice && (
              <p className="queued-task-notice" role="status">
                {row.notice}
              </p>
            )}
            <div className="conversation-task-actions">
              <button
                type="button"
                className="button quiet small"
                data-queue-action="steer"
                disabled={disabled}
                onClick={() => void runAction(row.taskId, snapshot.actions.onSteer)}
              >
                插队发送
              </button>
              <button
                type="button"
                className="button quiet small"
                data-queue-action="edit"
                disabled={disabled}
                onClick={() => void runAction(row.taskId, snapshot.actions.onEdit)}
              >
                编辑后重新排
              </button>
              <button
                type="button"
                className="button quiet small"
                data-queue-action="cancel"
                disabled={disabled}
                onClick={() => void runAction(row.taskId, snapshot.actions.onCancel)}
              >
                取消
              </button>
            </div>
          </article>
        );
      })}
    </>
  );
}
