using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;

namespace SignDesk.Connector.App;

/// <summary>Tray icons drawn at run time: a fingerprint mark on a coloured tile (green ready, amber warning, grey off).</summary>
internal static class AppIcons
{
    public static readonly Color Ready = Color.FromArgb(22, 128, 61);
    public static readonly Color Warning = Color.FromArgb(180, 110, 0);
    public static readonly Color Off = Color.FromArgb(110, 116, 125);
    public static readonly Color Brand = Color.FromArgb(37, 99, 235);

    public static Icon Make(Color tile, int size = 32)
    {
        using var bmp = new Bitmap(size, size);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            var r = size / 5f;
            using var path = new GraphicsPath();
            path.AddArc(0, 0, r * 2, r * 2, 180, 90);
            path.AddArc(size - 1 - r * 2, 0, r * 2, r * 2, 270, 90);
            path.AddArc(size - 1 - r * 2, size - 1 - r * 2, r * 2, r * 2, 0, 90);
            path.AddArc(0, size - 1 - r * 2, r * 2, r * 2, 90, 90);
            path.CloseFigure();
            using (var b = new SolidBrush(tile)) g.FillPath(b, path);
            using var pen = new Pen(Color.White, Math.Max(1.5f, size / 16f)) { StartCap = LineCap.Round, EndCap = LineCap.Round };
            var c = size / 2f;
            for (var i = 1; i <= 3; i++)
            {
                var rr = size * 0.11f * i;
                g.DrawArc(pen, c - rr, c - rr + size * 0.06f, rr * 2, rr * 2, 200, 220 - i * 10);
            }
            g.DrawLine(pen, c, c + size * 0.06f, c, c + size * 0.22f);
        }
        var h = bmp.GetHicon();
        try { return (Icon)Icon.FromHandle(h).Clone(); }
        finally { DestroyIcon(h); }
    }

    [DllImport("user32.dll")]
    private static extern bool DestroyIcon(IntPtr handle);
}
