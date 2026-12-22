$ErrorActionPreference='Stop'
$d="$env:LOCALAPPDATA/Programs/SoundSwitch"
$refs=@(Get-ChildItem "$PSHOME/ref/*.dll"|ForEach-Object FullName)+@(Get-ChildItem "$d/NAudio*.dll"|ForEach-Object FullName)+@("$d/SoundSwitch.Audio.Manager.dll")
Add-Type -Path (Get-ChildItem "$PSScriptRoot/*.cs").FullName -ReferencedAssemblies $refs -CompilerOptions '/nullable:enable' -OutputAssembly "$PSScriptRoot/FlyMixer.dll" -IgnoreWarnings
