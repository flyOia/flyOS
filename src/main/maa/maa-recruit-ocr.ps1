$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]
$method = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Wait-RecruitOperation($Operation, [Type]$ResultType) {
    $task = $method.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
    return $task.GetAwaiter().GetResult()
}
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new("zh-Hans"))
if ($null -eq $engine) { throw "Chinese OCR is unavailable" }
while ($null -ne ($line = [Console]::ReadLine())) {
    $memory = [System.IO.MemoryStream]::new([Convert]::FromBase64String($line))
    $inputStream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
    try {
        $decoder = Wait-RecruitOperation ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($inputStream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bitmap = Wait-RecruitOperation ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        try {
            $answer = Wait-RecruitOperation ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
            $lines = @($answer.Lines | ForEach-Object { $_.Text })
            [Console]::WriteLine((ConvertTo-Json -InputObject $lines -Compress))
        } finally { $bitmap.Dispose() }
    } finally { $inputStream.Dispose(); $memory.Dispose() }
}
