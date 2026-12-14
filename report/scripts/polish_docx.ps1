param(
  [Parameter(Mandatory=$true)][string]$DocxPath,
  [string]$AssetsDir = (Join-Path (Split-Path $PSScriptRoot -Parent) 'assets'),
  [string]$CoverConfigPath = ''
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Escape-Xml([string]$val) {
  if ($null -eq $val) { return '' }
  return [System.Security.SecurityElement]::Escape($val)
}

function Load-CoverConfig([string]$explicitPath, [string]$assetsDir, [string]$docxPath) {
  $cfg = [ordered]@{
    school           = 'HỌC VIỆN CÔNG NGHỆ BƯU CHÍNH VIỄN THÔNG'
    faculty          = 'KHOA CÔNG NGHỆ THÔNG TIN'
    docType          = 'BÁO CÁO BÀI TẬP LỚN'
    courseTitleLines = @('TÊN HỌC PHẦN')
    topicTitle       = "ĐỀ TÀI:`nTÊN ĐỀ TÀI BÁO CÁO"
    lecturerLabel    = 'Giảng viên hướng dẫn:'
    lecturer         = '[Họ tên giảng viên]'
    courseCodeLabel  = 'Lớp học phần:'
    courseCode       = '[Mã lớp học phần]'
    groupLabel       = 'Nhóm thực hiện:'
    group            = '[Nhóm ...]'
    membersLabel     = 'Sinh viên thực hiện:'
    members          = @('[Họ và tên] – [Mã sinh viên]')
    locationYear     = 'Hà Nội – 2026'
    tocTitle         = 'MỤC LỤC'
    showCoverBorder  = $true
    coverBorder      = 'cover_border.png'
    primaryLogo      = 'logo_ptit.png'
    facultyLogo      = ''
  }

  $candidates = @()
  if (-not [string]::IsNullOrWhiteSpace($explicitPath)) { $candidates += $explicitPath }
  $candidates += (Join-Path (Split-Path $assetsDir -Parent) 'cover.json')
  $candidates += (Join-Path (Split-Path $docxPath -Parent) 'cover.json')

  foreach ($cand in $candidates) {
    if ($cand -and (Test-Path $cand)) {
      $loaded = [System.IO.File]::ReadAllText($cand, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
      foreach ($prop in $loaded.PSObject.Properties) {
        $cfg[$prop.Name] = $prop.Value
      }
      break
    }
  }
  return $cfg
}

$coverCfg = Load-CoverConfig $CoverConfigPath $AssetsDir $DocxPath
$workDir = Join-Path ([System.IO.Path]::GetTempPath()) ("polish_docx_" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $workDir | Out-Null

function Read-XmlFile([string]$p) {
  $xml = New-Object System.Xml.XmlDocument
  $xml.PreserveWhitespace = $true
  $xml.Load($p)
  return $xml
}

function Save-XmlFile([System.Xml.XmlDocument]$xml, [string]$p) {
  $settings = New-Object System.Xml.XmlWriterSettings
  $settings.Encoding = New-Object System.Text.UTF8Encoding($false)
  $settings.Indent = $false
  $xw = [System.Xml.XmlWriter]::Create($p, $settings)
  try { $xml.Save($xw) } finally { $xw.Close() }
}

$wNs = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
$rNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
$relNs = 'http://schemas.openxmlformats.org/package/2006/relationships'
$wpNs = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
$aNs = 'http://schemas.openxmlformats.org/drawingml/2006/main'
$picNs = 'http://schemas.openxmlformats.org/drawingml/2006/picture'
$wp14Ns = 'http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing'

function Parse-Fragment([System.Xml.XmlDocument]$doc, [string]$xmlFragment) {
  $wrapped = "<root xmlns:w=`"$wNs`" xmlns:r=`"$rNs`" xmlns:wp=`"$wpNs`" xmlns:a=`"$aNs`" xmlns:pic=`"$picNs`" xmlns:wp14=`"$wp14Ns`">$xmlFragment</root>"
  $fragDoc = New-Object System.Xml.XmlDocument
  $fragDoc.PreserveWhitespace = $true
  $fragDoc.LoadXml($wrapped)
  $nodes = New-Object 'System.Collections.Generic.List[System.Xml.XmlNode]'
  foreach ($ch in $fragDoc.DocumentElement.ChildNodes) {
    if ($ch.NodeType -eq [System.Xml.XmlNodeType]::Element) {
      [void]$nodes.Add($doc.ImportNode($ch, $true))
    }
  }
  return $nodes.ToArray()
}

try {
  # 1. Extract DOCX cleanly
  $zipRead = [System.IO.Compression.ZipFile]::OpenRead($DocxPath)
  foreach ($entry in $zipRead.Entries) {
    if ([string]::IsNullOrEmpty($entry.Name)) { continue }
    $relPath = $entry.FullName -replace '/', [System.IO.Path]::DirectorySeparatorChar
    $dest = Join-Path $workDir $relPath
    New-Item -ItemType Directory -Force -Path (Split-Path $dest -Parent) | Out-Null
    $fs = [System.IO.File]::Create($dest)
    $s = $entry.Open()
    $s.CopyTo($fs)
    $s.Close(); $fs.Close()
  }
  $zipRead.Dispose()

  # 2. Copy optional cover assets (border + logos)
  $mediaDir = Join-Path $workDir 'word\media'
  New-Item -ItemType Directory -Force -Path $mediaDir | Out-Null
  $hasBorder = $false
  $hasPrimaryLogo = $false
  $hasFacultyLogo = $false

  $borderFile = [string]$coverCfg['coverBorder']
  if ($coverCfg['showCoverBorder'] -and -not [string]::IsNullOrWhiteSpace($borderFile)) {
    $src = Join-Path $AssetsDir $borderFile
    if (Test-Path $src) {
      Copy-Item $src (Join-Path $mediaDir 'cover_border.png') -Force
      $hasBorder = $true
    }
  }
  $primaryLogoFile = [string]$coverCfg['primaryLogo']
  if (-not [string]::IsNullOrWhiteSpace($primaryLogoFile)) {
    $src = Join-Path $AssetsDir $primaryLogoFile
    if (Test-Path $src) {
      Copy-Item $src (Join-Path $mediaDir 'logo_ptit.png') -Force
      $hasPrimaryLogo = $true
    }
  }
  $facultyLogoFile = [string]$coverCfg['facultyLogo']
  if (-not [string]::IsNullOrWhiteSpace($facultyLogoFile)) {
    $src = Join-Path $AssetsDir $facultyLogoFile
    if (Test-Path $src) {
      Copy-Item $src (Join-Path $mediaDir 'logo_faculty.png') -Force
      $hasFacultyLogo = $true
    }
  }

  # 3. Create clean Headers & Footers (strictly NO paragraph borders or divider rules)
  $hdrEmpty = @"
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="$wNs" xmlns:r="$rNs"><w:p><w:pPr><w:pStyle w:val="Header"/></w:pPr></w:p></w:hdr>
"@
  $ftrEmpty = @"
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="$wNs" xmlns:r="$rNs"><w:p><w:pPr><w:pStyle w:val="Footer"/></w:pPr></w:p></w:ftr>
"@
  $ftrRoman = @"
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="$wNs" xmlns:r="$rNs">
  <w:p>
    <w:pPr><w:pStyle w:val="Footer"/><w:spacing w:before="40" w:after="0"/><w:jc w:val="center"/></w:pPr>
    <w:r><w:rPr><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:fldChar w:fldCharType="begin"/></w:r>
    <w:r><w:rPr><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>
    <w:r><w:rPr><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:fldChar w:fldCharType="separate"/></w:r>
    <w:r><w:rPr><w:noProof/><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>i</w:t></w:r>
    <w:r><w:rPr><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:fldChar w:fldCharType="end"/></w:r>
  </w:p>
</w:ftr>
"@
  $locYearEsc = Escape-Xml ([string]$coverCfg['locationYear'])
  $ftrCover = @"
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="$wNs" xmlns:r="$rNs">
  <w:p>
    <w:pPr><w:pStyle w:val="Footer"/><w:spacing w:before="0" w:after="0"/><w:jc w:val="center"/></w:pPr>
    <w:r><w:rPr><w:b/><w:bCs/><w:color w:val="000000"/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr><w:t>$locYearEsc</w:t></w:r>
  </w:p>
</w:ftr>
"@
  $hdrBody = $hdrEmpty
  $ftrBody = @"
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="$wNs" xmlns:r="$rNs">
  <w:p>
    <w:pPr><w:pStyle w:val="Footer"/><w:spacing w:before="40" w:after="0"/><w:jc w:val="center"/></w:pPr>
    <w:r><w:rPr><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:fldChar w:fldCharType="begin"/></w:r>
    <w:r><w:rPr><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>
    <w:r><w:rPr><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:fldChar w:fldCharType="separate"/></w:r>
    <w:r><w:rPr><w:noProof/><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>1</w:t></w:r>
    <w:r><w:rPr><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:fldChar w:fldCharType="end"/></w:r>
  </w:p>
</w:ftr>
"@
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText((Join-Path $workDir 'word\header_ptit_empty.xml'), $hdrEmpty, $utf8NoBom)
  [System.IO.File]::WriteAllText((Join-Path $workDir 'word\footer_ptit_empty.xml'), $ftrEmpty, $utf8NoBom)
  [System.IO.File]::WriteAllText((Join-Path $workDir 'word\footer_ptit_cover.xml'), $ftrCover, $utf8NoBom)
  [System.IO.File]::WriteAllText((Join-Path $workDir 'word\footer_ptit_roman.xml'), $ftrRoman, $utf8NoBom)
  [System.IO.File]::WriteAllText((Join-Path $workDir 'word\header_ptit_body.xml'), $hdrBody, $utf8NoBom)
  [System.IO.File]::WriteAllText((Join-Path $workDir 'word\footer_ptit_body.xml'), $ftrBody, $utf8NoBom)

  # Register header/footer XML parts in [Content_Types].xml
  $ctPath = Join-Path $workDir '[Content_Types].xml'
  $ctXml = Read-XmlFile $ctPath
  $ctNs = $ctXml.DocumentElement.NamespaceURI
  $mgrCt = New-Object System.Xml.XmlNamespaceManager($ctXml.NameTable); $mgrCt.AddNamespace('ct', $ctNs)
  if (-not $ctXml.SelectSingleNode("//ct:Default[@Extension='png']", $mgrCt)) {
    $d = $ctXml.CreateElement('Default', $ctNs); $d.SetAttribute('Extension', 'png'); $d.SetAttribute('ContentType', 'image/png'); $ctXml.DocumentElement.PrependChild($d) | Out-Null
  }
  foreach ($ov in @(
    @{ Part = '/word/header_ptit_empty.xml'; Type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml' },
    @{ Part = '/word/footer_ptit_empty.xml'; Type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml' },
    @{ Part = '/word/footer_ptit_cover.xml'; Type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml' },
    @{ Part = '/word/footer_ptit_roman.xml'; Type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml' },
    @{ Part = '/word/header_ptit_body.xml'; Type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml' },
    @{ Part = '/word/footer_ptit_body.xml'; Type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml' }
  )) {
    if (-not $ctXml.SelectSingleNode("//ct:Override[@PartName='$($ov.Part)']", $mgrCt)) {
      $o = $ctXml.CreateElement('Override', $ctNs); $o.SetAttribute('PartName', $ov.Part); $o.SetAttribute('ContentType', $ov.Type); $ctXml.DocumentElement.AppendChild($o) | Out-Null
    }
  }
  Save-XmlFile $ctXml $ctPath

  # Register relationships in word/_rels/document.xml.rels
  $relsPath = Join-Path $workDir 'word\_rels\document.xml.rels'
  $relsXml = Read-XmlFile $relsPath
  $mgrR = New-Object System.Xml.XmlNamespaceManager($relsXml.NameTable); $mgrR.AddNamespace('r', $relNs)
  $relEntries = @(
    @{ Id = 'rIdHdrEmpty'; Type = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/header'; Target = 'header_ptit_empty.xml' },
    @{ Id = 'rIdFtrEmpty'; Type = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer'; Target = 'footer_ptit_empty.xml' },
    @{ Id = 'rIdFtrCover'; Type = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer'; Target = 'footer_ptit_cover.xml' },
    @{ Id = 'rIdFtrRoman'; Type = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer'; Target = 'footer_ptit_roman.xml' },
    @{ Id = 'rIdHdrBody';  Type = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/header'; Target = 'header_ptit_body.xml' },
    @{ Id = 'rIdFtrBody';  Type = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer'; Target = 'footer_ptit_body.xml' }
  )
  if ($hasBorder) {
    $relEntries += @{ Id = 'rIdCoverBorder'; Type = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image'; Target = 'media/cover_border.png' }
  }
  if ($hasPrimaryLogo) {
    $relEntries += @{ Id = 'rIdLogoPtit'; Type = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image'; Target = 'media/logo_ptit.png' }
  }
  if ($hasFacultyLogo) {
    $relEntries += @{ Id = 'rIdLogoFaculty'; Type = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image'; Target = 'media/logo_faculty.png' }
  }
  foreach ($rel in $relEntries) {
    $ex = $relsXml.SelectSingleNode("//r:Relationship[@Id='$($rel.Id)']", $mgrR)
    if ($ex) { $ex.ParentNode.RemoveChild($ex) | Out-Null }
    $el = $relsXml.CreateElement('Relationship', $relNs)
    $el.SetAttribute('Id', $rel.Id); $el.SetAttribute('Type', $rel.Type); $el.SetAttribute('Target', $rel.Target)
    $relsXml.DocumentElement.AppendChild($el) | Out-Null
  }
  Save-XmlFile $relsXml $relsPath

  # Remove legacy footnote/endnote separator lines if not needed? Keep Word settings clean and enable updateFields.
  $settingsPath = Join-Path $workDir 'word\settings.xml'
  if (Test-Path $settingsPath) {
    $setXml = Read-XmlFile $settingsPath
    $mgrSet = New-Object System.Xml.XmlNamespaceManager($setXml.NameTable); $mgrSet.AddNamespace('w', $wNs)
    if (-not $setXml.SelectSingleNode('//w:updateFields', $mgrSet)) {
      $uf = $setXml.CreateElement('w', 'updateFields', $wNs)
      $null = $uf.SetAttribute('val', $wNs, 'true')
      $setXml.DocumentElement.AppendChild($uf) | Out-Null
      Save-XmlFile $setXml $settingsPath
    }
  }

  # 4. Upgrade word/styles.xml to clean Times New Roman academic standard
  $stylesPath = Join-Path $workDir 'word\styles.xml'
  $stylesXml = Read-XmlFile $stylesPath
  $mgrS = New-Object System.Xml.XmlNamespaceManager($stylesXml.NameTable); $mgrS.AddNamespace('w', $wNs)

  $docDef = $stylesXml.SelectSingleNode('//w:docDefaults', $mgrS)
  if ($docDef) {
    $defFrag = @"
<w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:eastAsia="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:color w:val="000000"/><w:sz w:val="24"/><w:szCs w:val="24"/><w:lang w:val="vi-VN" w:eastAsia="vi-VN" w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:before="0" w:after="100" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault>
"@
    $docDef.RemoveAll()
    foreach ($n in (Parse-Fragment $stylesXml $defFrag)) { $docDef.AppendChild($n) | Out-Null }
  }

  function Upsert-Style([string]$styleId, [string]$styleXmlStr) {
    $allMatching = @($stylesXml.SelectNodes("//w:style[@w:styleId='$styleId']", $mgrS))
    $nodes = @(Parse-Fragment $stylesXml $styleXmlStr)
    $newNode = $nodes[0]
    if ($allMatching.Count -gt 0) {
      $allMatching[0].ParentNode.ReplaceChild($newNode, $allMatching[0]) | Out-Null
      for ($i = 1; $i -lt $allMatching.Count; $i++) {
        $allMatching[$i].ParentNode.RemoveChild($allMatching[$i]) | Out-Null
      }
    } else {
      $stylesXml.DocumentElement.AppendChild($newNode) | Out-Null
    }
  }

  Upsert-Style 'Normal' @"
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="0" w:after="100" w:line="276" w:lineRule="auto"/><w:jc w:val="left"/></w:pPr><w:rPr><w:rFonts w:ascii="Times New Roman" w:eastAsia="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:color w:val="000000"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:style>
"@
  Upsert-Style 'BodyText' @"
<w:style w:type="paragraph" w:styleId="BodyText"><w:name w:val="Body Text"/><w:basedOn w:val="Normal"/><w:link w:val="BodyTextChar"/><w:qFormat/><w:pPr><w:spacing w:before="0" w:after="100" w:line="276" w:lineRule="auto"/><w:jc w:val="left"/></w:pPr></w:style>
"@
  Upsert-Style 'Compact' @"
<w:style w:type="paragraph" w:customStyle="1" w:styleId="Compact"><w:name w:val="Compact"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="15" w:after="25" w:line="240" w:lineRule="auto"/><w:jc w:val="left"/></w:pPr><w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:style>
"@
  Upsert-Style 'Header' @"
<w:style w:type="paragraph" w:styleId="Header"><w:name w:val="header"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="left"/></w:pPr><w:rPr><w:color w:val="000000"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:style>
"@
  Upsert-Style 'Footer' @"
<w:style w:type="paragraph" w:styleId="Footer"><w:name w:val="footer"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr><w:rPr><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:style>
"@
  Upsert-Style 'Heading1' @"
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="160" w:after="140"/><w:jc w:val="center"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:bCs/><w:color w:val="000000"/><w:sz w:val="30"/><w:szCs w:val="30"/></w:rPr></w:style>
"@
  Upsert-Style 'Heading2' @"
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:unhideWhenUsed/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="180" w:after="70"/><w:jc w:val="left"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:bCs/><w:color w:val="000000"/><w:sz w:val="27"/><w:szCs w:val="27"/></w:rPr></w:style>
"@
  Upsert-Style 'Heading3' @"
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:unhideWhenUsed/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="130" w:after="50"/><w:jc w:val="left"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:bCs/><w:color w:val="000000"/><w:sz w:val="25"/><w:szCs w:val="25"/></w:rPr></w:style>
"@
  Upsert-Style 'Heading4' @"
<w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:unhideWhenUsed/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="110" w:after="45"/><w:jc w:val="left"/><w:outlineLvl w:val="3"/></w:pPr><w:rPr><w:b/><w:bCs/><w:color w:val="000000"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:style>
"@
  Upsert-Style 'Heading5' @"
<w:style w:type="paragraph" w:styleId="Heading5"><w:name w:val="heading 5"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:unhideWhenUsed/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="90" w:after="35"/><w:ind w:left="140"/><w:jc w:val="left"/><w:outlineLvl w:val="4"/></w:pPr><w:rPr><w:b/><w:bCs/><w:i/><w:iCs/><w:color w:val="000000"/><w:sz w:val="23"/><w:szCs w:val="23"/></w:rPr></w:style>
"@
  foreach ($hcCol in @($stylesXml.SelectNodes("//w:style[starts-with(@w:styleId,'Heading')]//w:color", $mgrS))) {
    $null = $hcCol.SetAttribute('val', $wNs, '000000')
  }
  foreach ($staleId in @('TableCaption0', 'TableCaption1')) {
    foreach ($sn in @($stylesXml.SelectNodes("//w:style[@w:styleId='$staleId']", $mgrS))) {
      $sn.ParentNode.RemoveChild($sn) | Out-Null
    }
  }
  # TableCaption placed ABOVE tables: keepNext binds caption directly to the table below
  Upsert-Style 'TableCaption' @"
<w:style w:type="paragraph" w:customStyle="1" w:styleId="TableCaption"><w:name w:val="Table Caption"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="110" w:after="50"/><w:jc w:val="center"/></w:pPr><w:rPr><w:i/><w:iCs/><w:color w:val="000000"/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr></w:style>
"@
  Upsert-Style 'ImageCaption' @"
<w:style w:type="paragraph" w:customStyle="1" w:styleId="ImageCaption"><w:name w:val="Image Caption"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:spacing w:before="40" w:after="160"/><w:jc w:val="center"/></w:pPr><w:rPr><w:i/><w:iCs/><w:color w:val="000000"/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr></w:style>
"@
  Upsert-Style 'CaptionedFigure' @"
<w:style w:type="paragraph" w:customStyle="1" w:styleId="CaptionedFigure"><w:name w:val="Captioned Figure"/><w:basedOn w:val="Normal"/><w:next w:val="ImageCaption"/><w:pPr><w:keepNext/><w:spacing w:before="120" w:after="40"/><w:jc w:val="center"/></w:pPr></w:style>
"@
  Upsert-Style 'Figure' @"
<w:style w:type="paragraph" w:customStyle="1" w:styleId="Figure"><w:name w:val="Figure"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="120" w:after="40"/><w:jc w:val="center"/></w:pPr></w:style>
"@
  Upsert-Style 'VerbatimChar' @"
<w:style w:type="character" w:customStyle="1" w:styleId="VerbatimChar"><w:name w:val="Verbatim Char"/><w:basedOn w:val="DefaultParagraphFont"/><w:rPr><w:rFonts w:ascii="Consolas" w:eastAsia="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:color w:val="0F172A"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:style>
"@
  Upsert-Style 'SourceCode' @"
<w:style w:type="paragraph" w:customStyle="1" w:styleId="SourceCode"><w:name w:val="Source Code"/><w:basedOn w:val="Normal"/><w:pPr><w:keepLines/><w:pBdr><w:top w:val="single" w:sz="4" w:space="6" w:color="CBD5E1"/><w:left w:val="single" w:sz="18" w:space="8" w:color="2563EB"/><w:bottom w:val="single" w:sz="4" w:space="6" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:space="6" w:color="CBD5E1"/></w:pBdr><w:shd w:val="clear" w:color="auto" w:fill="F8FAFC"/><w:spacing w:before="80" w:after="100" w:line="225" w:lineRule="auto"/><w:ind w:left="140" w:right="140"/><w:jc w:val="left"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:eastAsia="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:color w:val="0F172A"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr></w:style>
"@
  Upsert-Style 'TOC1' @"
<w:style w:type="paragraph" w:styleId="TOC1"><w:name w:val="toc 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="39"/><w:unhideWhenUsed/><w:pPr><w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9061"/></w:tabs><w:spacing w:before="28" w:after="10" w:line="216" w:lineRule="auto"/><w:jc w:val="left"/></w:pPr><w:rPr><w:b/><w:bCs/><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:style>
"@
  Upsert-Style 'TOC2' @"
<w:style w:type="paragraph" w:styleId="TOC2"><w:name w:val="toc 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="39"/><w:unhideWhenUsed/><w:pPr><w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9061"/></w:tabs><w:spacing w:before="4" w:after="8" w:line="210" w:lineRule="auto"/><w:ind w:left="280"/><w:jc w:val="left"/></w:pPr><w:rPr><w:color w:val="000000"/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr></w:style>
"@
  Upsert-Style 'TOC3' @"
<w:style w:type="paragraph" w:styleId="TOC3"><w:name w:val="toc 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="39"/><w:unhideWhenUsed/><w:pPr><w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9061"/></w:tabs><w:spacing w:after="4" w:line="204" w:lineRule="auto"/><w:ind w:left="560"/><w:jc w:val="left"/></w:pPr><w:rPr><w:color w:val="000000"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:style>
"@
  Upsert-Style 'TableGrid' @"
<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:uiPriority w:val="39"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/></w:tblBorders><w:tblCellMar><w:top w:w="50" w:type="dxa"/><w:left w:w="75" w:type="dxa"/><w:bottom w:w="50" w:type="dxa"/><w:right w:w="75" w:type="dxa"/></w:tblCellMar></w:tblPr><w:pPr><w:spacing w:before="15" w:after="20" w:line="230" w:lineRule="auto"/><w:jc w:val="left"/></w:pPr><w:rPr><w:rFonts w:ascii="Times New Roman" w:eastAsia="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:color w:val="000000"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr></w:style>
"@
  Upsert-Style 'Table' @"
<w:style w:type="table" w:default="1" w:styleId="Table"><w:name w:val="Table"/><w:basedOn w:val="TableGrid"/><w:qFormat/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/></w:tblBorders><w:tblCellMar><w:top w:w="50" w:type="dxa"/><w:left w:w="75" w:type="dxa"/><w:bottom w:w="50" w:type="dxa"/><w:right w:w="75" w:type="dxa"/></w:tblCellMar></w:tblPr><w:pPr><w:spacing w:before="15" w:after="20" w:line="230" w:lineRule="auto"/><w:jc w:val="left"/></w:pPr><w:rPr><w:rFonts w:ascii="Times New Roman" w:eastAsia="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:color w:val="000000"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr></w:style>
"@
  Save-XmlFile $stylesXml $stylesPath

  # 5. Transform word/document.xml
  $docPath = Join-Path $workDir 'word\document.xml'
  $docXml = Read-XmlFile $docPath
  $mgrD = New-Object System.Xml.XmlNamespaceManager($docXml.NameTable)
  $mgrD.AddNamespace('w', $wNs)
  $mgrD.AddNamespace('wp', $wpNs)
  $body = $docXml.SelectSingleNode('/w:document/w:body', $mgrD)

  $firstSdt = $body.SelectSingleNode('./w:sdt', $mgrD)
  if ($firstSdt) { $body.RemoveChild($firstSdt) | Out-Null }

  foreach ($p in @($body.SelectNodes('./w:p', $mgrD))) {
    $txt = $p.InnerText.Trim()
    if ($txt -eq '__PTIT_COVER_PAGE__') {
      $borderDrawing = ''
      if ($hasBorder) {
        $borderDrawing = @"
  <w:r>
    <w:rPr><w:noProof/></w:rPr>
    <w:drawing>
      <wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="0" behindDoc="1" locked="1" layoutInCell="1" allowOverlap="1">
        <wp:simplePos x="0" y="0"/>
        <wp:positionH relativeFrom="page"><wp:align>center</wp:align></wp:positionH>
        <wp:positionV relativeFrom="page"><wp:align>center</wp:align></wp:positionV>
        <wp:extent cx="6696000" cy="9552960"/>
        <wp:effectExtent l="0" t="0" r="0" b="0"/>
        <wp:wrapNone/>
        <wp:docPr id="9001" name="CoverFrameBorder"/>
        <wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="$aNs" noChangeAspect="1"/></wp:cNvGraphicFramePr>
        <a:graphic xmlns:a="$aNs"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
          <pic:pic xmlns:pic="$picNs">
            <pic:nvPicPr><pic:cNvPr id="0" name="cover_border.png"/><pic:cNvPicPr/></pic:nvPicPr>
            <pic:blipFill><a:blip r:embed="rIdCoverBorder"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
            <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6696000" cy="9552960"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
          </pic:pic>
        </a:graphicData></a:graphic>
      </wp:anchor>
    </w:drawing>
  </w:r>
"@
      }

      $logoXml = ''
      if ($hasPrimaryLogo -and $hasFacultyLogo) {
        $logoXml = @"
<w:tbl>
  <w:tblPr><w:tblW w:w="0" w:type="auto"/><w:jc w:val="center"/><w:tblBorders><w:top w:val="none"/><w:left w:val="none"/><w:bottom w:val="none"/><w:right w:val="none"/><w:insideH w:val="none"/><w:insideV w:val="none"/></w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="0" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar></w:tblPr>
  <w:tblGrid><w:gridCol w:w="1672"/><w:gridCol w:w="879"/><w:gridCol w:w="2041"/></w:tblGrid>
  <w:tr>
    <w:trPr><w:jc w:val="center"/></w:trPr>
    <w:tc><w:tcPr><w:tcW w:w="1672" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:keepLines/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:noProof/></w:rPr><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="906469" cy="1152000"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="9002" name="Picture 9002"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="$aNs" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="$aNs"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="$picNs"><pic:nvPicPr><pic:cNvPr id="0" name="logo_ptit.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdLogoPtit"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="906469" cy="1152000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p></w:tc>
    <w:tc><w:tcPr><w:tcW w:w="879" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:keepLines/><w:jc w:val="center"/></w:pPr></w:p></w:tc>
    <w:tc><w:tcPr><w:tcW w:w="2041" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:keepLines/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:noProof/></w:rPr><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="1152000" cy="1152000"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="9003" name="Picture 9003"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="$aNs" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="$aNs"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="$picNs"><pic:nvPicPr><pic:cNvPr id="0" name="logo_faculty.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdLogoFaculty"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1152000" cy="1152000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p></w:tc>
  </w:tr>
</w:tbl>
"@
      } elseif ($hasPrimaryLogo -or $hasFacultyLogo) {
        $rIdSingle = if ($hasPrimaryLogo) { 'rIdLogoPtit' } else { 'rIdLogoFaculty' }
        $cxSingle = if ($hasPrimaryLogo) { '906469' } else { '1152000' }
        $logoXml = @"
<w:p><w:pPr><w:keepLines/><w:spacing w:before="0" w:after="0"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:noProof/></w:rPr><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="$cxSingle" cy="1152000"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="9002" name="Picture 9002"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="$aNs" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="$aNs"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="$picNs"><pic:nvPicPr><pic:cNvPr id="0" name="logo.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="$rIdSingle"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="$cxSingle" cy="1152000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
"@
      }

      $schoolEsc = Escape-Xml ([string]$coverCfg['school'])
      $facultyEsc = Escape-Xml ([string]$coverCfg['faculty'])
      $docTypeEsc = Escape-Xml ([string]$coverCfg['docType'])
      $courseLines = @($coverCfg['courseTitleLines'] | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
      if ($courseLines.Count -eq 0) { $courseLines = @('TÊN HỌC PHẦN') }

      $courseXml = ''
      for ($li = 0; $li -lt $courseLines.Count; $li++) {
        $beforeSp = if ($li -eq 0) { '0' } else { '0' }
        $afterSp = if ($li -eq ($courseLines.Count - 1)) { '320' } else { '60' }
        $lineEsc = Escape-Xml ([string]$courseLines[$li])
        $courseXml += "<w:p><w:pPr><w:keepLines/><w:spacing w:before=`"$beforeSp`" w:after=`"$afterSp`" w:line=`"269`" w:lineRule=`"auto`"/><w:jc w:val=`"center`"/></w:pPr><w:r><w:rPr><w:b/><w:bCs/><w:color w:val=`"000000`"/><w:sz w:val=`"48`"/><w:szCs w:val=`"48`"/></w:rPr><w:t>$lineEsc</w:t></w:r></w:p>`n"
      }

      $topicLines = @(([string]$coverCfg['topicTitle']) -split "`r?`n")
      $topicRuns = ''
      for ($ti = 0; $ti -lt $topicLines.Count; $ti++) {
        $brTag = if ($ti -gt 0) { '<w:br/>' } else { '' }
        $tEsc = Escape-Xml $topicLines[$ti]
        $topicRuns += "<w:r><w:rPr><w:b/><w:bCs/><w:color w:val=`"000000`"/><w:sz w:val=`"27`"/><w:szCs w:val=`"27`"/></w:rPr>${brTag}<w:t>$tEsc</w:t></w:r>"
      }

      $metaRowsXml = ''
      $singleRows = @(
        @{ Label = [string]$coverCfg['lecturerLabel']; Value = [string]$coverCfg['lecturer'] },
        @{ Label = [string]$coverCfg['courseCodeLabel']; Value = [string]$coverCfg['courseCode'] },
        @{ Label = [string]$coverCfg['groupLabel']; Value = [string]$coverCfg['group'] }
      )
      foreach ($sr in $singleRows) {
        if ([string]::IsNullOrWhiteSpace($sr.Value)) { continue }
        $lEsc = Escape-Xml $sr.Label
        $vEsc = Escape-Xml $sr.Value
        $metaRowsXml += "<w:tr><w:trPr><w:jc w:val=`"center`"/></w:trPr><w:tc><w:tcPr><w:tcW w:w=`"2891`" w:type=`"dxa`"/></w:tcPr><w:p><w:pPr><w:keepLines/><w:spacing w:before=`"0`" w:after=`"60`" w:line=`"288`" w:lineRule=`"auto`"/></w:pPr><w:r><w:rPr><w:b/><w:bCs/><w:color w:val=`"000000`"/><w:sz w:val=`"26`"/><w:szCs w:val=`"26`"/></w:rPr><w:t>$lEsc</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:tcW w:w=`"4365`" w:type=`"dxa`"/></w:tcPr><w:p><w:pPr><w:keepLines/><w:spacing w:before=`"0`" w:after=`"60`" w:line=`"288`" w:lineRule=`"auto`"/></w:pPr><w:r><w:rPr><w:color w:val=`"000000`"/><w:sz w:val=`"26`"/><w:szCs w:val=`"26`"/></w:rPr><w:t>$vEsc</w:t></w:r></w:p></w:tc></w:tr>`n"
      }

      $members = @($coverCfg['members'] | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
      if ($members.Count -gt 0) {
        $memLabelEsc = Escape-Xml ([string]$coverCfg['membersLabel'])
        $memParas = ''
        for ($mi = 0; $mi -lt $members.Count; $mi++) {
          $mAfter = if ($mi -eq ($members.Count - 1)) { '0' } else { '50' }
          $mEsc = Escape-Xml ([string]$members[$mi])
          $memParas += "<w:p><w:pPr><w:keepLines/><w:spacing w:before=`"0`" w:after=`"$mAfter`" w:line=`"288`" w:lineRule=`"auto`"/></w:pPr><w:r><w:rPr><w:color w:val=`"000000`"/><w:sz w:val=`"26`"/><w:szCs w:val=`"26`"/></w:rPr><w:t>$mEsc</w:t></w:r></w:p>"
        }
        $metaRowsXml += "<w:tr><w:trPr><w:jc w:val=`"center`"/></w:trPr><w:tc><w:tcPr><w:tcW w:w=`"2891`" w:type=`"dxa`"/></w:tcPr><w:p><w:pPr><w:keepLines/><w:spacing w:before=`"0`" w:after=`"0`" w:line=`"288`" w:lineRule=`"auto`"/></w:pPr><w:r><w:rPr><w:b/><w:bCs/><w:color w:val=`"000000`"/><w:sz w:val=`"26`"/><w:szCs w:val=`"26`"/></w:rPr><w:t>$memLabelEsc</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:tcW w:w=`"4365`" w:type=`"dxa`"/></w:tcPr>$memParas</w:tc></w:tr>`n"
      }

      $coverFtrId = if ([string]::IsNullOrWhiteSpace($locYearEsc)) { 'rIdFtrEmpty' } else { 'rIdFtrCover' }
      $facultyPara = ''
      if (-not [string]::IsNullOrWhiteSpace($facultyEsc)) {
        $facultyPara = "<w:p><w:pPr><w:keepLines/><w:spacing w:before=`"0`" w:after=`"400`"/><w:jc w:val=`"center`"/></w:pPr><w:r><w:rPr><w:b/><w:bCs/><w:color w:val=`"000000`"/><w:sz w:val=`"26`"/><w:szCs w:val=`"26`"/></w:rPr><w:t>$facultyEsc</w:t></w:r></w:p>"
      }

      $coverXml = @"
<w:p>
  <w:pPr><w:keepLines/><w:spacing w:before="140" w:after="40"/><w:jc w:val="center"/></w:pPr>
  $borderDrawing
  <w:r><w:rPr><w:b/><w:bCs/><w:color w:val="000000"/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr><w:t>$schoolEsc</w:t></w:r>
</w:p>
$facultyPara
$logoXml
<w:p><w:pPr><w:keepLines/><w:spacing w:before="780" w:after="60" w:line="269" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:bCs/><w:color w:val="000000"/><w:sz w:val="48"/><w:szCs w:val="48"/></w:rPr><w:t>$docTypeEsc</w:t></w:r></w:p>
$courseXml
<w:p><w:pPr><w:keepLines/><w:spacing w:before="0" w:after="680" w:line="293" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr>$topicRuns</w:p>
<w:tbl>
  <w:tblPr><w:tblW w:w="0" w:type="auto"/><w:jc w:val="center"/><w:tblBorders><w:top w:val="none"/><w:left w:val="none"/><w:bottom w:val="none"/><w:right w:val="none"/><w:insideH w:val="none"/><w:insideV w:val="none"/></w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:top w:w="15" w:type="dxa"/><w:left w:w="30" w:type="dxa"/><w:bottom w:w="25" w:type="dxa"/><w:right w:w="30" w:type="dxa"/></w:tblCellMar></w:tblPr>
  <w:tblGrid><w:gridCol w:w="2891"/><w:gridCol w:w="4365"/></w:tblGrid>
  $metaRowsXml
</w:tbl>
<w:p>
  <w:pPr>
    <w:spacing w:before="0" w:after="0"/>
    <w:sectPr>
      <w:headerReference w:type="default" r:id="rIdHdrEmpty"/>
      <w:footerReference w:type="default" r:id="$coverFtrId"/>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1720" w:right="1417" w:bottom="1900" w:left="1417" w:header="708" w:footer="1440" w:gutter="0"/>
      <w:pgNumType w:start="1"/>
      <w:cols w:space="720"/>
    </w:sectPr>
  </w:pPr>
</w:p>
"@
      foreach ($n in (Parse-Fragment $docXml $coverXml)) { $body.InsertBefore($n, $p) | Out-Null }
      $body.RemoveChild($p) | Out-Null
    }
    elseif ($txt -eq '__PTIT_TOC_PLACEHOLDER__') {
      $tocTitleEsc = Escape-Xml ([string]$coverCfg['tocTitle'])
      $tocXml = @"
<w:p><w:pPr><w:keepNext/><w:spacing w:before="80" w:after="90"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:bCs/><w:color w:val="000000"/><w:sz w:val="30"/><w:szCs w:val="30"/></w:rPr><w:t>$tocTitleEsc</w:t></w:r></w:p>
<w:sdt>
  <w:sdtPr>
    <w:id w:val="901001"/>
    <w:docPartObj><w:docPartGallery w:val="Table of Contents"/><w:docPartUnique/></w:docPartObj>
  </w:sdtPr>
  <w:sdtContent>
    <w:p><w:pPr><w:pStyle w:val="TOC1"/></w:pPr><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \o "1-3" \h \z \u </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Đang cập nhật mục lục...</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>
  </w:sdtContent>
</w:sdt>
"@
      foreach ($n in (Parse-Fragment $docXml $tocXml)) { $body.InsertBefore($n, $p) | Out-Null }
      $body.RemoveChild($p) | Out-Null
    }
    elseif ($txt -eq '__PTIT_SECTION_MAIN__') {
      $body.RemoveChild($p) | Out-Null
    }
  }

  # Set final body <w:sectPr>: empty header (no rule), clean centered decimal footer starting at 1
  $finalSect = $body.SelectSingleNode('./w:sectPr', $mgrD)
  $sec3Xml = @"
<w:sectPr>
  <w:headerReference w:type="default" r:id="rIdHdrEmpty"/>
  <w:footerReference w:type="default" r:id="rIdFtrBody"/>
  <w:pgSz w:w="11906" w:h="16838"/>
  <w:pgMar w:top="1247" w:right="1134" w:bottom="1247" w:left="1701" w:header="708" w:footer="708" w:gutter="0"/>
  <w:pgNumType w:fmt="decimal" w:start="1"/>
  <w:cols w:space="720"/>
</w:sectPr>
"@
  $newSec3 = @(Parse-Fragment $docXml $sec3Xml)[0]
  if ($finalSect) { $body.ReplaceChild($newSec3, $finalSect) | Out-Null } else { $body.AppendChild($newSec3) | Out-Null }

  # Force explicit pageBreakBefore on main Heading1 boundaries & keep TableCaption glued above its table
  $allParas = @($body.SelectNodes('./w:p', $mgrD))
  for ($pi = 0; $pi -lt $allParas.Count; $pi++) {
    $p = $allParas[$pi]
    $st = $p.SelectSingleNode('./w:pPr/w:pStyle/@w:val', $mgrD)
    if ($st -and $st.Value -eq 'Heading1') {
      $txt = $p.InnerText.Trim()
      if ($txt -match '^(CHƯƠNG\s+\d+|PHẦN\s+|LỜI MỞ ĐẦU|MỞ ĐẦU|LỜI CẢM ƠN|KẾT LUẬN|DANH MỤC\s+|TÀI LIỆU THAM KHẢO|PHỤ LỤC)') {
        $pPr = $p.SelectSingleNode('./w:pPr', $mgrD)
        if (-not $pPr.SelectSingleNode('./w:pageBreakBefore', $mgrD)) {
          $pb = $docXml.CreateElement('w', 'pageBreakBefore', $wNs)
          $pStyleNode = $pPr.SelectSingleNode('./w:pStyle', $mgrD)
          if ($pStyleNode) { $pPr.InsertAfter($pb, $pStyleNode) | Out-Null } else { $pPr.PrependChild($pb) | Out-Null }
        }
        $prev = $p.PreviousSibling
        while ($prev -and ($prev.LocalName -match '^bookmark')) { $prev = $prev.PreviousSibling }
        if ($prev -and $prev.LocalName -eq 'p' -and $prev.InnerText.Trim() -eq '' -and $prev.SelectSingleNode('.//w:br[@w:type="page"]', $mgrD) -and -not $prev.SelectSingleNode('.//w:sectPr', $mgrD)) {
          $body.RemoveChild($prev) | Out-Null
        }
      }
    }
    if ($st -and $st.Value -in @('TableCaption0','TableCaption')) {
      $pPrTc = $p.SelectSingleNode('./w:pPr', $mgrD)
      $psNode = $pPrTc.SelectSingleNode('./w:pStyle', $mgrD)
      foreach ($tag in @('keepNext','spacing','jc')) {
        $oldT = $pPrTc.SelectSingleNode("./w:$tag", $mgrD)
        if ($oldT) { $pPrTc.RemoveChild($oldT) | Out-Null }
      }
      $newPs = $docXml.CreateElement('w', 'pStyle', $wNs)
      $null = $newPs.SetAttribute('val', $wNs, 'TableCaption')
      $pPrTc.ReplaceChild($newPs, $psNode) | Out-Null
      $knTc = $docXml.CreateElement('w', 'keepNext', $wNs); $pPrTc.AppendChild($knTc) | Out-Null
      $spTc = $docXml.CreateElement('w', 'spacing', $wNs); $null = $spTc.SetAttribute('before', $wNs, '110'); $null = $spTc.SetAttribute('after', $wNs, '50'); $pPrTc.AppendChild($spTc) | Out-Null
      $jcTc = $docXml.CreateElement('w', 'jc', $wNs); $null = $jcTc.SetAttribute('val', $wNs, 'center'); $pPrTc.AppendChild($jcTc) | Out-Null
    }
    if ($st -and $st.Value -in @('BlockText','Preformatted')) {
      $null = $p.SelectSingleNode('./w:pPr/w:pStyle', $mgrD).SetAttribute('val', $wNs, 'SourceCode')
    }
    $drawing = $p.SelectSingleNode('.//w:drawing', $mgrD)
    if ($drawing -and -not $drawing.SelectSingleNode('.//wp:anchor', $mgrD)) {
      $pPr = $p.SelectSingleNode('./w:pPr', $mgrD)
      if (-not $pPr) { $pPr = $docXml.CreateElement('w', 'pPr', $wNs); $p.PrependChild($pPr) | Out-Null }
      if (-not $pPr.SelectSingleNode('./w:keepNext', $mgrD)) {
        $kn = $docXml.CreateElement('w', 'keepNext', $wNs)
        $pStyleNode = $pPr.SelectSingleNode('./w:pStyle', $mgrD)
        if ($pStyleNode) { $pPr.InsertAfter($kn, $pStyleNode) | Out-Null } else { $pPr.PrependChild($kn) | Out-Null }
      }
      if (-not $pPr.SelectSingleNode('./w:jc', $mgrD)) {
        $jc = $docXml.CreateElement('w', 'jc', $wNs); $null = $jc.SetAttribute('val', $wNs, 'center'); $pPr.AppendChild($jc) | Out-Null
      }
      foreach ($ext in @($drawing.SelectNodes('.//wp:extent', $mgrD))) {
        $cx = [int64]$ext.GetAttribute('cx')
        $cy = [int64]$ext.GetAttribute('cy')
        if ($cx -gt 0 -and $cy -gt 0) {
          $maxW = 5544000; $maxH = 7200000
          $scale = 1.0
          if ($cx -gt $maxW) { $scale = [Math]::Min($scale, $maxW / $cx) }
          if ($cy -gt $maxH) { $scale = [Math]::Min($scale, $maxH / $cy) }
          if ($scale -lt 1.0) {
            $ncx = [int64][Math]::Round($cx * $scale)
            $ncy = [int64][Math]::Round($cy * $scale)
            $null = $ext.SetAttribute('cx', "$ncx")
            $null = $ext.SetAttribute('cy', "$ncy")
            $aMgr = New-Object System.Xml.XmlNamespaceManager($docXml.NameTable); $aMgr.AddNamespace('a', $aNs)
            foreach ($xfExt in @($drawing.SelectNodes('.//a:ext', $aMgr))) {
              $null = $xfExt.SetAttribute('cx', "$ncx")
              $null = $xfExt.SetAttribute('cy', "$ncy")
            }
          }
        }
      }
    }
  }

  # 6. Upgrade ALL content tables: smart proportional column widths (sum = 9071 dxa), cantSplit, tblHeader
  $TOTAL_W = 9071
  foreach ($tbl in @($body.SelectNodes('./w:tbl', $mgrD))) {
    $tblPr = $tbl.SelectSingleNode('./w:tblPr', $mgrD)
    if ($tblPr -and $tblPr.InnerXml -match 'w:val="none"') { continue }

    $rows = @($tbl.SelectNodes('./w:tr', $mgrD))
    if ($rows.Count -eq 0) { continue }
    $firstCells = @($rows[0].SelectNodes('./w:tc', $mgrD))
    $nCols = $firstCells.Count
    if ($nCols -le 0) { continue }

    $colNames = @()
    for ($c = 0; $c -lt $nCols; $c++) { $colNames += ($firstCells[$c].InnerText -replace '\s+', ' ').Trim() }
    $hdr0 = $colNames[0]

    $widths = $null
    $cellSz = '19'
    $cellPadH = '75'
    $isCenterCol = New-Object bool[] $nCols

    if ($nCols -eq 6 -and $hdr0 -eq 'Field') {
      # Standard 6-column DB schema table (Field | Type | Null | Key | Default | Extra)
      $hasLongKey = $false
      foreach ($r in $rows) {
        $cs = @($r.SelectNodes('./w:tc', $mgrD))
        if ($cs.Count -gt 3 -and $cs[3].InnerText.Trim().Length -gt 5) { $hasLongKey = $true; break }
      }
      $widths = if ($hasLongKey) { @(1940, 1500, 480, 1280, 1020, 2851) } else { @(2080, 1480, 560, 580, 1180, 3191) }
      $cellPadH = '60'
      $isCenterCol[2] = $true; if (-not $hasLongKey) { $isCenterCol[3] = $true }
    } else {
      $colScores = New-Object double[] $nCols
      $minWidths = New-Object int[] $nCols

      for ($c = 0; $c -lt $nCols; $c++) {
        $hdrTxt = $colNames[$c]
        $sumLen = 0
        $maxLen = 0
        foreach ($r in $rows) {
          $cells = @($r.SelectNodes('./w:tc', $mgrD))
          if ($c -lt $cells.Count) {
            $t = ($cells[$c].InnerText -replace '\s+', ' ').Trim()
            if ($t.Length -gt $maxLen) { $maxLen = $t.Length }
            $sumLen += [Math]::Min($t.Length, 140)
          }
        }
        $avgLen = $sumLen / [Math]::Max(1, $rows.Count)
        $score = [Math]::Max($avgLen * 1.15, $maxLen * 0.65)
        $minW = [Math]::Max(520, [Math]::Min(1800, ($hdrTxt.Length * 95) + 260))

        if ($hdrTxt -match '^(STT|TT)$') {
          $minW = 540; $score = 4; $isCenterCol[$c] = $true
        } elseif ($hdrTxt -match '^(Null|Tầng|Số test|Lỗi|Lỗi %|Tỷ lệ lỗi|Mẫu|Số mẫu)$') {
          $minW = 680; $score = 8; $isCenterCol[$c] = $true
        } elseif ($hdrTxt -match '^(Kết quả|Trạng thái)$') {
          $minW = 920; $score = 12; $isCenterCol[$c] = $true
        } elseif ($hdrTxt -match '^(Mã|Ký hiệu|Mã ca|Thấp nhất|Cao nhất|Trung bình|Trung vị|95%|Thông lượng)') {
          $minW = [Math]::Max(860, [Math]::Min(1400, $hdrTxt.Length * 95 + 220))
          $score = [Math]::Max($score, 12)
          if ($hdrTxt -match '^(Thấp nhất|Cao nhất|Trung bình|Trung vị|95%|Thông lượng|Số người|Tổng số)') { $isCenterCol[$c] = $true }
        } elseif ($hdrTxt -match '^(Kiểu dữ liệu|Kiểu)$') {
          $minW = 1350; $score = [Math]::Max($score, 20)
        } elseif ($hdrTxt -match '^(Tên bảng|Tên trường|Thuộc tính|Mặc định)') {
          $minW = 1400; $score = [Math]::Max($score, 22)
        }
        $minWidths[$c] = $minW
        $colScores[$c] = [Math]::Max(6.0, $score)
      }

      if ($nCols -ge 8) {
        $cellSz = '18'; $cellPadH = '50'
      }

      $sumMin = ($minWidths | Measure-Object -Sum).Sum
      $widths = New-Object int[] $nCols
      if ($sumMin -ge $TOTAL_W) {
        for ($c = 0; $c -lt $nCols; $c++) {
          $widths[$c] = [int][Math]::Floor($TOTAL_W * $minWidths[$c] / $sumMin)
        }
      } else {
        $rem = $TOTAL_W - $sumMin
        $sumScore = ($colScores | Measure-Object -Sum).Sum
        for ($c = 0; $c -lt $nCols; $c++) {
          $widths[$c] = $minWidths[$c] + [int][Math]::Floor($rem * ($colScores[$c] / $sumScore))
        }
      }
      $widestIdx = 0
      for ($c = 1; $c -lt $nCols; $c++) { if ($widths[$c] -gt $widths[$widestIdx]) { $widestIdx = $c } }
      $widths[$widestIdx] += ($TOTAL_W - ($widths | Measure-Object -Sum).Sum)
    }

    if (-not $tblPr) { $tblPr = $docXml.CreateElement('w', 'tblPr', $wNs); $tbl.PrependChild($tblPr) | Out-Null }
    $tblPr.RemoveAll()
    $cellPadV = if ($rows.Count -ge 16) { '40' } else { '48' }
    $tblPrFrag = @"
<w:tblStyle w:val="TableGrid"/>
<w:tblW w:w="$TOTAL_W" w:type="dxa"/>
<w:tblBorders>
  <w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/>
  <w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/>
  <w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/>
  <w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/>
  <w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/>
  <w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/>
</w:tblBorders>
<w:tblLayout w:type="fixed"/>
<w:tblCellMar><w:top w:w="$cellPadV" w:type="dxa"/><w:left w:w="$cellPadH" w:type="dxa"/><w:bottom w:w="$cellPadV" w:type="dxa"/><w:right w:w="$cellPadH" w:type="dxa"/></w:tblCellMar>
<w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="1"/>
"@
    foreach ($n in @(Parse-Fragment $docXml $tblPrFrag)) { $tblPr.AppendChild($n) | Out-Null }

    $tblGrid = $tbl.SelectSingleNode('./w:tblGrid', $mgrD)
    if ($tblGrid) { $tblGrid.RemoveAll() } else { $tblGrid = $docXml.CreateElement('w', 'tblGrid', $wNs); $tbl.InsertAfter($tblGrid, $tblPr) | Out-Null }
    for ($c = 0; $c -lt $nCols; $c++) {
      $gc = $docXml.CreateElement('w', 'gridCol', $wNs)
      $null = $gc.SetAttribute('w', $wNs, "$($widths[$c])")
      $tblGrid.AppendChild($gc) | Out-Null
    }

    for ($ri = 0; $ri -lt $rows.Count; $ri++) {
      $tr = $rows[$ri]
      $trPr = $tr.SelectSingleNode('./w:trPr', $mgrD)
      if (-not $trPr) { $trPr = $docXml.CreateElement('w', 'trPr', $wNs); $tr.PrependChild($trPr) | Out-Null }
      if (-not $trPr.SelectSingleNode('./w:cantSplit', $mgrD)) { $trPr.AppendChild($docXml.CreateElement('w', 'cantSplit', $wNs)) | Out-Null }
      if ($ri -eq 0 -and -not $trPr.SelectSingleNode('./w:tblHeader', $mgrD)) { $trPr.AppendChild($docXml.CreateElement('w', 'tblHeader', $wNs)) | Out-Null }

      $cells = @($tr.SelectNodes('./w:tc', $mgrD))
      for ($ci = 0; $ci -lt $cells.Count; $ci++) {
        $tc = $cells[$ci]
        $tcPr = $tc.SelectSingleNode('./w:tcPr', $mgrD)
        if (-not $tcPr) { $tcPr = $docXml.CreateElement('w', 'tcPr', $wNs); $tc.PrependChild($tcPr) | Out-Null }
        $tcPr.RemoveAll()
        if ($ci -lt $widths.Count) {
          $tcW = $docXml.CreateElement('w', 'tcW', $wNs)
          $null = $tcW.SetAttribute('w', $wNs, "$($widths[$ci])")
          $null = $tcW.SetAttribute('type', $wNs, 'dxa')
          $tcPr.AppendChild($tcW) | Out-Null
        }
        if ($ri -eq 0) {
          $va = $docXml.CreateElement('w', 'vAlign', $wNs); $null = $va.SetAttribute('val', $wNs, 'center'); $tcPr.AppendChild($va) | Out-Null
        }

        foreach ($cp in @($tc.SelectNodes('./w:p', $mgrD))) {
          $cpPr = $cp.SelectSingleNode('./w:pPr', $mgrD)
          if (-not $cpPr) { $cpPr = $docXml.CreateElement('w', 'pPr', $wNs); $cp.PrependChild($cpPr) | Out-Null }
          foreach ($tag in @('keepNext','spacing','jc')) {
            $oldTag = $cpPr.SelectSingleNode("./w:$tag", $mgrD)
            if ($oldTag) { $cpPr.RemoveChild($oldTag) | Out-Null }
          }
          if ($ri -eq 0) {
            $kn = $docXml.CreateElement('w', 'keepNext', $wNs)
            $cpStyle = $cpPr.SelectSingleNode('./w:pStyle', $mgrD)
            if ($cpStyle) { $cpPr.InsertAfter($kn, $cpStyle) | Out-Null } else { $cpPr.PrependChild($kn) | Out-Null }
          }
          $sp = $docXml.CreateElement('w', 'spacing', $wNs)
          $null = $sp.SetAttribute('before', $wNs, '15'); $null = $sp.SetAttribute('after', $wNs, '20'); $null = $sp.SetAttribute('line', $wNs, '230'); $null = $sp.SetAttribute('lineRule', $wNs, 'auto')
          $cpPr.AppendChild($sp) | Out-Null

          $jc = $docXml.CreateElement('w', 'jc', $wNs)
          if ($ci -lt $isCenterCol.Count -and $isCenterCol[$ci]) { $null = $jc.SetAttribute('val', $wNs, 'center') } else { $null = $jc.SetAttribute('val', $wNs, 'left') }
          $cpPr.AppendChild($jc) | Out-Null

          foreach ($run in @($cp.SelectNodes('.//w:r', $mgrD))) {
            $rPr = $run.SelectSingleNode('./w:rPr', $mgrD)
            if (-not $rPr) { $rPr = $docXml.CreateElement('w', 'rPr', $wNs); $run.PrependChild($rPr) | Out-Null }
            $hadBold = $null -ne $rPr.SelectSingleNode('./w:b', $mgrD)
            $hadItalic = $null -ne $rPr.SelectSingleNode('./w:i', $mgrD)
            $rStyleNode = $rPr.SelectSingleNode('./w:rStyle', $mgrD)
            $rPr.RemoveAll()
            if ($rStyleNode -and $ri -gt 0) { $rPr.AppendChild($rStyleNode) | Out-Null }
            if ($ri -eq 0 -or $hadBold) {
              $rPr.AppendChild($docXml.CreateElement('w', 'b', $wNs)) | Out-Null
              $rPr.AppendChild($docXml.CreateElement('w', 'bCs', $wNs)) | Out-Null
            }
            if ($hadItalic) {
              $rPr.AppendChild($docXml.CreateElement('w', 'i', $wNs)) | Out-Null
              $rPr.AppendChild($docXml.CreateElement('w', 'iCs', $wNs)) | Out-Null
            }
            $colEl = $docXml.CreateElement('w', 'color', $wNs)
            $null = $colEl.SetAttribute('val', $wNs, '000000')
            $rPr.AppendChild($colEl) | Out-Null
            $szEl = $docXml.CreateElement('w', 'sz', $wNs); $null = $szEl.SetAttribute('val', $wNs, $cellSz); $rPr.AppendChild($szEl) | Out-Null
            $szCsEl = $docXml.CreateElement('w', 'szCs', $wNs); $null = $szCsEl.SetAttribute('val', $wNs, $cellSz); $rPr.AppendChild($szCsEl) | Out-Null
          }
        }
      }
    }
  }

  # Guarantee zero trailing blank page when document ends with a table right before final sectPr
  $finalSecNode = $body.SelectSingleNode('./w:sectPr', $mgrD)
  if ($finalSecNode) {
    $prevEl = $finalSecNode.PreviousSibling
    while ($prevEl -and ($prevEl.LocalName -match '^bookmark')) { $prevEl = $prevEl.PreviousSibling }
    if ($prevEl -and $prevEl.LocalName -eq 'tbl') {
      $tinyPara = @(Parse-Fragment $docXml '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/><w:szCs w:val="2"/></w:rPr></w:pPr></w:p>')[0]
      $body.InsertBefore($tinyPara, $finalSecNode) | Out-Null
    } elseif ($prevEl -and $prevEl.LocalName -eq 'p' -and $prevEl.InnerText.Trim() -eq '') {
      $pPrTail = $prevEl.SelectSingleNode('./w:pPr', $mgrD)
      if (-not $pPrTail) { $pPrTail = $docXml.CreateElement('w', 'pPr', $wNs); $prevEl.PrependChild($pPrTail) | Out-Null }
      $pPrTail.RemoveAll()
      foreach ($n in @(Parse-Fragment $docXml '<w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/><w:szCs w:val="2"/></w:rPr>')) { $pPrTail.AppendChild($n) | Out-Null }
    }
  }

  $tcFixed = 0
  foreach ($ps in @($docXml.SelectNodes('.//w:pStyle[@w:val="TableCaption0"]', $mgrD))) {
    $pPrNode = $ps.ParentNode
    $newPs = $docXml.CreateElement('w', 'pStyle', $wNs)
    $null = $newPs.SetAttribute('val', $wNs, 'TableCaption')
    $pPrNode.ReplaceChild($newPs, $ps) | Out-Null
    $tcFixed++
  }
  if ($tcFixed -gt 0) { Write-Host "Normalized TableCaption styles: $tcFixed" }

  Save-XmlFile $docXml $docPath

  # 7. Repack DOCX strictly with forward slashes '/'
  $tmpOut = "$DocxPath.tmp"
  if (Test-Path $tmpOut) { Remove-Item $tmpOut -Force }
  $outFs = [System.IO.File]::Open($tmpOut, [System.IO.FileMode]::Create)
  $zipWrite = New-Object System.IO.Compression.ZipArchive($outFs, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    $allFiles = Get-ChildItem $workDir -Recurse -File
    foreach ($f in $allFiles) {
      $rel = $f.FullName.Substring($workDir.Length + 1).Replace('\', '/')
      $ent = $zipWrite.CreateEntry($rel, [System.IO.Compression.CompressionLevel]::Optimal)
      $es = $ent.Open()
      $fsIn = [System.IO.File]::OpenRead($f.FullName)
      $fsIn.CopyTo($es)
      $fsIn.Close(); $es.Close()
    }
  } finally {
    $zipWrite.Dispose()
    $outFs.Close()
  }
  Move-Item $tmpOut $DocxPath -Force
  Write-Host "Polished DOCX cleanly: $DocxPath ($([Math]::Round((Get-Item $DocxPath).Length / 1KB, 1)) KB)"
} finally {
  if (Test-Path $workDir) { Remove-Item $workDir -Recurse -Force -ErrorAction SilentlyContinue }
}
