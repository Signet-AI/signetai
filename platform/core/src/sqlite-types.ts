export interface MigrationDb {
    exec(sql: string): void;
    prepare(sql: string): {
        run(...args: unknown[]): void;
        get(...args: unknown[]): Record<string, unknown> | null | undefined;
        all(...args: unknown[]): Record<string, unknown>[];
        finalize?: () => void;
    };
}
