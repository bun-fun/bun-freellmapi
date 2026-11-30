<?php
declare(strict_types=1);

namespace Freellmapi\Db;

use PDO;
use Throwable;

/**
 * PDO-backed replacement for the Bun `bun:sqlite` / `node:sqlite` adapters.
 *
 * Mirrors the small synchronous `Db` contract from
 * server/src/db/types.ts: prepare() / exec() / transaction() / pragma(),
 * plus the `name` / `memory` file metadata that lib/crypto.ts relies on to
 * locate the .encryption-key file next to the database.
 */
final class DbStatement
{
    public function __construct(private readonly \PDOStatement $stmt)
    {
    }

    /** Single row as an assoc array, or null — matches bun:sqlite .get(). */
    public function get(mixed ...$params): ?array
    {
        $this->bind($params);
        $row = $this->stmt->fetch(PDO::FETCH_ASSOC);
        return $row === false ? null : $row;
    }

    public function all(mixed ...$params): array
    {
        $this->bind($params);
        return $this->stmt->fetchAll(PDO::FETCH_ASSOC) ?: [];
    }

    /** Matches bun:sqlite .run(): { changes, lastInsertRowid }. */
    public function run(mixed ...$params): array
    {
        $this->bind($params);
        $this->stmt->execute();
        return [
            'changes' => $this->stmt->rowCount(),
            'lastInsertRowid' => (int) $this->stmt->PDO->lastInsertId(),
        ];
    }

    private function bind(array $params): void
    {
        // bun:sqlite accepts positional params; PDO uses ? placeholders the same way.
        foreach ($params as $i => $value) {
            if (is_bool($value)) {
                $value = $value ? 1 : 0;
            }
            $this->stmt->bindValue($i + 1, $value);
        }
    }
}

final class Database
{
    private int $savepointSequence = 0;

    public function __construct(
        public readonly string $name,
        public readonly bool $memory,
        public readonly PDO $pdo,
    ) {
    }

    public function prepare(string $sql): DbStatement
    {
        return new DbStatement($this->pdo->prepare($sql));
    }

    public function exec(string $sql): void
    {
        $this->pdo->exec($sql);
    }

    /**
     * Read- or write-pragma, matching bun-sqlite.ts's pragma(): set requests
     * (containing `=`) run as statements and return null; read requests return
     * the single row. busy_timeout is spelled "timeout" when read back, so it
     * is mapped back to busy_timeout for callers.
     */
    public function pragma(string $source): mixed
    {
        $trimmed = trim($source);
        if (preg_match('/=[^=]/', $trimmed)) {
            $this->pdo->exec("PRAGMA {$trimmed}");
            return null;
        }
        $row = $this->pdo->query("PRAGMA {$trimmed}")?->fetch(PDO::FETCH_ASSOC) ?: null;
        if ($row === null) {
            return null;
        }
        if (array_key_exists('timeout', $row)) {
            return ['busy_timeout' => $row['timeout']];
        }
        return $row;
    }

    /**
     * Synchronous transaction wrapper with savepoint nesting, exactly like the
     * bun-sqlite.ts adapter: BEGIN/COMMIT at the outermost level, SAVEPOINT /
     * RELEASE / ROLLBACK TO nested.
     */
    public function transaction(callable $fn): mixed
    {
        $outermost = !$this->pdo->inTransaction();
        $savepoint = 'freellmapi_tx_' . (++$this->savepointSequence);

        $this->pdo->exec($outermost ? 'BEGIN' : "SAVEPOINT {$savepoint}");
        if (!$outermost) {
            // PDO's inTransaction() only tracks BEGIN, so emulate the depth.
            $this->nestDepth++;
        }

        try {
            $result = $fn();
            $this->pdo->exec($outermost ? 'COMMIT' : "RELEASE SAVEPOINT {$savepoint}");
            return $result;
        } catch (Throwable $error) {
            try {
                if ($outermost) {
                    $this->pdo->exec('ROLLBACK');
                } else {
                    $this->pdo->exec("ROLLBACK TO SAVEPOINT {$savepoint}");
                    $this->pdo->exec("RELEASE SAVEPOINT {$savepoint}");
                }
            } catch (Throwable) {
                // Preserve the original callback/commit error.
            }
            throw $error;
        } finally {
            if (!$outermost) {
                $this->nestDepth--;
            }
        }
    }

    private int $nestDepth = 0;

    public function inTransaction(): bool
    {
        return $this->pdo->inTransaction() || $this->nestDepth > 0;
    }

    public function close(): void
    {
        // PDO closes on destruct; explicit null-out for clarity.
    }
}
