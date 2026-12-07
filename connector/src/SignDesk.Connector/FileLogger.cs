using Microsoft.Extensions.Logging;

namespace SignDesk.Connector.App;

/// <summary>
/// Plain daily log files in %LOCALAPPDATA%\SignDesk Connector\logs, kept 14 days. Only events and
/// ids are logged: never images, capture tokens or the connector key.
/// </summary>
internal sealed class FileLogger : ILogger
{
    private readonly object _lock = new();
    public static string Folder => Path.Combine(Settings.ConnectorSettings.Folder, "logs");
    public event Action<string>? Logged;

    public FileLogger()
    {
        Directory.CreateDirectory(Folder);
        foreach (var f in Directory.GetFiles(Folder, "connector-*.log"))
            if (File.GetLastWriteTimeUtc(f) < DateTime.UtcNow.AddDays(-14)) try { File.Delete(f); } catch (IOException) { }
    }

    public string CurrentFile => Path.Combine(Folder, $"connector-{DateTime.Now:yyyyMMdd}.log");

    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
    public bool IsEnabled(LogLevel level) => level >= LogLevel.Information;

    public void Log<TState>(LogLevel level, EventId id, TState state, Exception? e, Func<TState, Exception?, string> format)
    {
        if (!IsEnabled(level)) return;
        var line = $"{DateTime.Now:yyyy-MM-dd HH:mm:ss} {level.ToString().ToUpperInvariant(),-11} {format(state, e)}{(e is null ? "" : " | " + e.GetType().Name + ": " + e.Message)}";
        lock (_lock)
        {
            try { File.AppendAllText(CurrentFile, line + Environment.NewLine); } catch (IOException) { }
        }
        Logged?.Invoke(line);
    }
}
