$ErrorActionPreference = 'Stop'

$reportDir = $PSScriptRoot
if (-not $reportDir) {
  $reportDir = Split-Path $MyInvocation.MyCommand.Path -Parent
}
$buildDir = Join-Path $reportDir 'build'
New-Item -ItemType Directory -Force -Path (Join-Path $buildDir 'images') | Out-Null

$scriptsDir = Join-Path $reportDir 'scripts'
if (-not (Test-Path (Join-Path $scriptsDir 'polish_docx.ps1'))) {
  $skillScriptsDir = Join-Path (Split-Path (Split-Path $reportDir -Parent) -Parent) 'scripts'
  if (Test-Path (Join-Path $skillScriptsDir 'polish_docx.ps1')) {
    $scriptsDir = $skillScriptsDir
  } else {
    throw "Could not find polish_docx.ps1 in $scriptsDir or $skillScriptsDir"
  }
}

$chapters = @(Get-ChildItem $reportDir -File -Filter '*.md' | Where-Object { $_.Name -match '^[0-9]{2}-.*\.md$' } | Sort-Object Name | ForEach-Object { $_.Name })
if ($chapters.Count -eq 0) {
  throw "No numbered chapter Markdown files ([0-9][0-9]-*.md) found in $reportDir"
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$sb = New-Object System.Text.StringBuilder
foreach ($c in $chapters) {
  $p = Join-Path $reportDir $c
  $txt = [System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8).TrimEnd()
  $txt = [regex]::Replace($txt, '(?m)^\s*<!--\s*include:\s*([^\s]+)\s*-->\s*$', {
    param($m)
    $incPath = Join-Path $reportDir ($m.Groups[1].Value -replace '/', [System.IO.Path]::DirectorySeparatorChar)
    if (-not (Test-Path $incPath)) { throw "Missing include file: $incPath" }
    return [System.IO.File]::ReadAllText($incPath, [System.Text.Encoding]::UTF8).TrimEnd()
  })
  [void]$sb.Append($txt)
  [void]$sb.Append("`n`n")
}
$mergedMd = Join-Path $buildDir 'bao-cao.md'
[System.IO.File]::WriteAllText($mergedMd, $sb.ToString(), $utf8NoBom)

# Stage images and Pandoc helper files cleanly
Get-ChildItem (Join-Path $buildDir 'images') -File | Remove-Item -Force -ErrorAction SilentlyContinue
$srcImages = Join-Path $reportDir 'images'
if (Test-Path $srcImages) {
  Get-ChildItem $srcImages -File -Filter '*.png' | Copy-Item -Destination (Join-Path $buildDir 'images') -Force
}
Copy-Item (Join-Path $reportDir 'fit-images.lua') $buildDir -Force
Copy-Item (Join-Path $reportDir 'ptit-layout.lua') $buildDir -Force
Copy-Item (Join-Path $reportDir 'reference.docx') $buildDir -Force

$outDocx = Join-Path $buildDir 'bao-cao.docx'

Write-Host "1/3 Running Pandoc via Docker (pandoc/core:3.8)..."
$mountPath = $buildDir -replace '\\', '/'
docker run --rm `
  -v "${mountPath}:/work" `
  -w /work `
  pandoc/core:3.8 `
  bao-cao.md `
  --from=markdown+pipe_tables+table_captions+raw_html+fenced_code_blocks+backtick_code_blocks `
  --to=docx `
  --lua-filter=fit-images.lua `
  --lua-filter=ptit-layout.lua `
  --reference-doc=reference.docx `
  -o bao-cao.docx

if ($LASTEXITCODE -ne 0 -or -not (Test-Path $outDocx)) {
  throw "Pandoc export failed!"
}

$coverCfg = Join-Path $reportDir 'cover.json'
Write-Host "2/3 Polishing cover, clean headers/footers, proportional tables & academic styles..."
& (Join-Path $scriptsDir 'polish_docx.ps1') -DocxPath $outDocx -AssetsDir (Join-Path $reportDir 'assets') -CoverConfigPath $coverCfg

Write-Host "3/3 Updating Word Table of Contents & pagination fields..."
& (Join-Path $scriptsDir 'update_toc_word.ps1') -DocxPath $outDocx

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zipChk = [System.IO.Compression.ZipFile]::OpenRead($outDocx)
$bad = @($zipChk.Entries | Where-Object { $_.FullName -like '*\*' })
$zipChk.Dispose()
if ($bad.Count -gt 0) {
  throw "Found $($bad.Count) backslash entries inside DOCX ZIP!"
}
Write-Host "BUILD COMPLETE: $outDocx ($((Get-Item $outDocx).Length) bytes, 0 backslash ZIP entries)"
