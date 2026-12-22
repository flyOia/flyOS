$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$dir=Join-Path $env:LOCALAPPDATA 'Programs/SoundSwitch'
[Reflection.Assembly]::LoadFrom("$dir/SoundSwitch.Audio.Manager.dll") | Out-Null
$audio=[SoundSwitch.Audio.Manager.AudioSwitcher]::Instance
foreach($lib in 'NAudio.Core','NAudio.Wasapi','NAudio.WinMM','NAudio'){
  [Reflection.Assembly]::LoadFrom("$dir/$lib.dll")|Out-Null
}
[Reflection.Assembly]::LoadFrom("$PSScriptRoot/mixer/FlyMixer.dll")|Out-Null
function Read-Endpoints {
  foreach($flow in 0,1){
    $current=$null
    try {$current=$audio.GetDefaultAudioDevice($flow,1)} catch {}
    try {
      foreach($item in $audio.GetAudioDevices($flow,1)){
        try {
          $row=@{id=$item.Id;name=$item.FriendlyName;flow=$flow;active=($item.Id -eq $current.Id)}
          if($row.active){
            $vol=$item.EndpointVolume
            try {$row.level=[int]($vol.MasterVolumeLevelScalar*100);$row.mute=$vol.Mute}
            finally {$vol.Dispose()}
          }
          $row
        } finally {$item.Dispose()}
      }
    } finally {if($current){$current.Dispose()}}
  }
}
while($null -ne ($line=[Console]::ReadLine())){
  try {
    $q=$line | ConvertFrom-Json
    if($q.op -in 'route','sessionLevel','sessionMute','addCopy','removeCopy','copyGain','stopAll'){
      [FlyMixer]::Change($q.op,$q.pid,$q.stamp,$q.id,$q.flow,$q.value,$q.key)
    } elseif($q.op -notin 'read','mix'){
      $target=Read-Endpoints | Where-Object id -eq $q.id | Select-Object -First 1
      if(!$target){throw '设备已断开，请刷新'}
      if($q.op -eq 'select'){
        foreach($role in 0,1){$audio.SwitchTo($target.id,$role)}
        if(!$audio.IsDefault($target.id,$target.flow,1)){throw '默认设备未切换，请重试'}
      } else {
        $dev=$audio.GetDefaultAudioDevice($target.flow,1)
        try {
          if($dev.Id -ne $target.id){throw '默认设备已改变，请刷新'}
          $v=$dev.EndpointVolume
          try {
            if($q.op -eq 'level'){$v.MasterVolumeLevelScalar=[single]($q.value/100)}
            elseif($q.op -eq 'mute'){$v.Mute=$q.value}
          } finally {$v.Dispose()}
        } finally {$dev.Dispose()}
      }
    }
    $result=@{devices=@(Read-Endpoints);mix=[FlyMixer]::Snapshot()}
  } catch {$result=@{error=$_.Exception.Message}}
  [Console]::WriteLine(($result|ConvertTo-Json -Depth 7 -Compress))
}

