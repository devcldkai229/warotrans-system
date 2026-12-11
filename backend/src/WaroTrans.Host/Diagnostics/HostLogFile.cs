using System.Collections.Concurrent;
using System.Text.Json;

namespace WaroTrans.Host.Diagnostics;

/// <summary>
/// The Host's own WARNING-and-above log lines, one JSON line each, in a daily file under <c>logs/</c>, kept
/// <see cref="RetentionDays"/> days. Before this the Host logged to the console only: an incident investigation could
/// not see what the backend itself complained about (AI design §7.5 O14). Writing is asynchronous (a bounded queue and
/// one writer thread), so logging never waits on the disk; when the queue is full a line is dropped and counted.
/// </summary>
public sealed class HostLogFile : IDisposable
{
    public const int RetentionDays = 7;
    private const int QueueLimit = 5000;
    private readonly string _directory;
    private readonly BlockingCollection<string> _queue = new(QueueLimit);
    private readonly Thread _writer;
    private long _dropped;

    public HostLogFile(string directory)
    {
        _directory = CreateWritable(directory);
        _writer = new Thread(WriteLoop) { IsBackground = true, Name = "host-log-file" };
        _writer.Start();
    }

    public string LogDirectory => _directory;

    /// <summary>
    /// The log folder, or one under the temp folder when it cannot be created (a read-only image, a non-root container
    /// user): a diagnostics file must never stop the Host from starting (AWS 2026-12-09: /app/logs denied, Host crashed).
    /// </summary>
    internal static string CreateWritable(string directory)
    {
        try
        {
            System.IO.Directory.CreateDirectory(directory);
            return directory;
        }
        catch (Exception e) when (e is UnauthorizedAccessException or IOException)
        {
            var fallback = Path.Combine(Path.GetTempPath(), "warotrans-host-logs");
            System.IO.Directory.CreateDirectory(fallback);
            return fallback;
        }
    }

    public long Dropped => Interlocked.Read(ref _dropped);

    public void Enqueue(DateTimeOffset at, LogLevel level, string category, string message, Exception? exception)
    {
        var line = JsonSerializer.Serialize(new HostLogLine(at, level.ToString(), category,
            message.Length > 2000 ? message[..2000] : message,
            exception is null ? null : $"{exception.GetType().Name}: {exception.Message}"));
        if (!_queue.TryAdd(line))
        {
            Interlocked.Increment(ref _dropped);
        }
    }

    private void WriteLoop()
    {
        var day = "";
        foreach (var line in _queue.GetConsumingEnumerable())
        {
            try
            {
                var today = DateTime.UtcNow.ToString("yyyy-MM-dd");
                if (today != day)
                {
                    day = today;
                    Prune(DateTimeOffset.UtcNow);
                }

                File.AppendAllText(Path.Combine(_directory, $"host-{today}.jsonl"), line + "\n");
            }
            catch (IOException)
            {
                Interlocked.Increment(ref _dropped);
            }
        }
    }

    /// <summary>Deletes the daily files older than the retention.</summary>
    public int Prune(DateTimeOffset now)
    {
        var removed = 0;
        foreach (var file in System.IO.Directory.EnumerateFiles(_directory, "host-*.jsonl"))
        {
            if (now - File.GetLastWriteTimeUtc(file) > TimeSpan.FromDays(RetentionDays))
            {
                try
                {
                    File.Delete(file);
                    removed++;
                }
                catch (IOException)
                {
                }
            }
        }

        return removed;
    }

    /// <summary>Lines in [from, to] (UTC), newest last, at most <paramref name="limit"/>.</summary>
    public IReadOnlyList<HostLogLine> Read(DateTimeOffset from, DateTimeOffset to, string? contains, int limit)
    {
        var lines = new List<HostLogLine>();
        for (var d = from.UtcDateTime.Date; d <= to.UtcDateTime.Date; d = d.AddDays(1))
        {
            var path = Path.Combine(_directory, $"host-{d:yyyy-MM-dd}.jsonl");
            if (!File.Exists(path))
            {
                continue;
            }

            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            using var reader = new StreamReader(stream);
            while (reader.ReadLine() is { } raw)
            {
                HostLogLine? line;
                try
                {
                    line = JsonSerializer.Deserialize<HostLogLine>(raw);
                }
                catch (JsonException)
                {
                    continue;
                }

                if (line is null || line.At < from || line.At > to)
                {
                    continue;
                }

                if (!string.IsNullOrEmpty(contains)
                    && !line.Message.Contains(contains, StringComparison.OrdinalIgnoreCase)
                    && !line.Category.Contains(contains, StringComparison.OrdinalIgnoreCase)
                    && line.Exception?.Contains(contains, StringComparison.OrdinalIgnoreCase) != true)
                {
                    continue;
                }

                lines.Add(line);
            }
        }

        return lines.Count <= limit ? lines : lines.GetRange(lines.Count - limit, limit);
    }

    public void Dispose()
    {
        _queue.CompleteAdding();
        _writer.Join(TimeSpan.FromSeconds(2));
        _queue.Dispose();
    }
}

public sealed record HostLogLine(DateTimeOffset At, string Level, string Category, string Message, string? Exception);

/// <summary>Feeds <see cref="HostLogFile"/> with every WARNING+ line of the Host's logging.</summary>
public sealed class HostLogFileProvider(HostLogFile file) : ILoggerProvider
{
    public ILogger CreateLogger(string categoryName) => new FileLogger(file, categoryName);

    public void Dispose()
    {
    }

    private sealed class FileLogger(HostLogFile file, string category) : ILogger
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => logLevel >= LogLevel.Warning && logLevel != LogLevel.None;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            if (!IsEnabled(logLevel))
            {
                return;
            }

            file.Enqueue(DateTimeOffset.UtcNow, logLevel, category, formatter(state, exception), exception);
        }
    }
}
