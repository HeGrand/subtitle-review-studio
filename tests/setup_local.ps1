param([Parameter(Mandatory=$true)][string]$Dir,[switch]$Full)
$ErrorActionPreference='Stop'
$here=(Resolve-Path -LiteralPath $Dir).Path
$assembly=[Reflection.Assembly]::LoadFile((Join-Path $here 'Setup.exe'))
$method=$assembly.GetType('StudioSetup').GetMethod('Install')
$base=Join-Path $here ('test-'+[guid]::NewGuid().ToString('N').Substring(0,6))
$base=Join-Path $PWD ('ix-'+[guid]::NewGuid().ToString('N').Substring(0,6))
New-Item -ItemType Directory -Path $base|Out-Null
$src=Join-Path $here 'components'
$global:lastMessage=''
$progress=[Action[int,string]]{param($n,$msg)
  if ($global:lastMessage -ne $msg -and ($n -eq 100 -or $msg.Contains('已复用') -or $msg.Contains('检查'))) {
    [Console]::WriteLine("$n% $msg")
  }
  $global:lastMessage=$msg
}
function Invoke-StudioInstall([string]$target,[string]$reuse,[string]$from,[bool]$gpu){
 $method.Invoke($null,@($target,$reuse,$from,$gpu,$progress))
}
$dest=Join-Path $base 'installed'
if(!$Full) {
 Copy-Item -LiteralPath (Join-Path $src 'models0.zip') -Destination $base
 $file=Join-Path $base 'models0.zip'
 $data=[IO.File]::ReadAllBytes($file)
 $data[4]=$data[4] -bxor 5
 [IO.File]::WriteAllBytes($file,$data)
 try {Invoke-StudioInstall $dest '' $base $false;throw 'should fail'} catch {
  if (!$_.Exception.ToString().Contains('校验失败')){throw}
 }
 if(Test-Path $dest){throw 'dirty destination'}
 Invoke-StudioInstall $dest '' $src $false
 if(Test-Path "$dest/.runtime/gpu"){throw 'optional GPU not omitted'}
 Invoke-StudioInstall "$base/second" $dest $base $false
 Invoke-StudioInstall "$base/third" $dest $src $true
 if(!(Test-Path "$base/third/.runtime/gpu/test.txt")){throw 'GPU missing'}
 Write-Output 'PASS rejected damaged component, retry, CPU-only, reuse without source and optional GPU'
} else {
 Invoke-StudioInstall $dest '' $src $true
 Write-Output $dest
}


