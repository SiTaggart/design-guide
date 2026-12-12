export type WorkflowContext = {
  instanceId: string;
};

export type WorkflowStepConfig = {
  retries?: {
    delay?: string;
    limit?: number;
  };
};

export class WorkflowEntrypoint<TEnv = object, TParams = object> {
  protected ctx: WorkflowContext;
  protected env: TEnv;
  protected payload?: TParams;

  constructor(ctx: WorkflowContext, env: TEnv) {
    this.ctx = ctx;
    this.env = env;
  }
}

export type WorkflowEvent<T> = {
  instanceId: string;
  payload: T;
  timestamp: Date;
  workflowName: string;
};

export type WorkflowStep = {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  do<T>(name: string, config: WorkflowStepConfig, callback: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: string | number): Promise<void>;
};
