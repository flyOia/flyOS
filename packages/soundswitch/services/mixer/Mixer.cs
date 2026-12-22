using System.Diagnostics;
using System.Linq;
using NAudio.CoreAudioApi;
using SoundRelay.Audio;
using SoundSwitch.Audio.Manager;
using SoundSwitch.Audio.Manager.Interop.Enum;
using Flow=SoundSwitch.Audio.Manager.Interop.Enum.EDataFlow;
using Role=SoundSwitch.Audio.Manager.Interop.Enum.ERole;

public static class FlyMixer {
  sealed class Copy : IDisposable {
    public readonly int pid;
    public readonly string id,stamp;
    public int gain;
    public volatile string? error;
    readonly ProcessLoopbackCapture capture;
    readonly OutputBranch branch;
    readonly MMDevice device;
    public Copy(int pid,string stamp,MMDevice device,int gain){
      this.pid=pid;this.stamp=stamp;this.device=device;id=device.ID;this.gain=gain;
      capture=new ProcessLoopbackCapture(pid,true);
      branch=new OutputBranch(capture.WaveFormat,device,gain/100f,0,false,false);
      capture.DataAvailable+=(_,e)=>branch.AddAppSamples(e.Buffer,e.BytesRecorded);
      capture.RecordingStopped+=(_,e)=>error=e.Exception?.Message??"复制已结束";
      branch.Stopped+=(_,e)=>error=e?.Message??"输出设备已停止";
      try {branch.Play();capture.Start();}catch{Dispose();throw;}
    }
    public void Gain(int x){branch.AppVolume=x/100f;gain=x;}
    public void Dispose(){capture.Dispose();branch.Dispose();device.Dispose();}
  }
  static readonly List<Copy> live=new();
  static readonly AudioSwitcher policy=AudioSwitcher.Instance;
  public static void Stop(){foreach(var x in live)x.Dispose();live.Clear();}
  static string Stamp(Process p)=>p.StartTime.ToFileTimeUtc().ToString();
  static void Each(Action<MMDevice,AudioSessionControl,int> visit){
    using var en=new MMDeviceEnumerator();
    foreach(var dev in en.EnumerateAudioEndPoints(DataFlow.All,DeviceState.Active)){
      using(dev){
        var sessions=dev.AudioSessionManager.Sessions;
        for(int i=0;i<sessions.Count;i++){
          using var s=sessions[i];
          int pid=(int)s.GetProcessID;
          if(pid>0 && pid!=Environment.ProcessId && (int)s.State!=2)visit(dev,s,pid);
        }
      }
    }
  }
  static string Pref(int pid,int flow)=>policy.GetUsedDevice((Flow)flow,(Role)1,(uint)pid)??"";
  public static object Snapshot(){
    var rows=new List<object>();
    var seen=new HashSet<int>();
    var apps=new List<object>();
    var active=new HashSet<(int,string)>();
    void Add(int pid){
      if(seen.Contains(pid))return;
      using var p=Process.GetProcessById(pid);
      var stamp=Stamp(p);
      apps.Add(new{pid,stamp,name=p.ProcessName,output=Pref(pid,0),input=Pref(pid,1)});
      seen.Add(pid);
    }
    Each((d,s,pid)=>{
      try{
        Add(pid);
        var playing=(int)s.State==1;
        if(playing && (int)d.DataFlow==0)active.Add((pid,d.ID));
        rows.Add(new{pid,id=d.ID,flow=(int)d.DataFlow,playing,key=s.GetSessionInstanceIdentifier,
          level=(int)Math.Round(s.SimpleAudioVolume.Volume*100),mute=s.SimpleAudioVolume.Mute});
      }catch(ArgumentException){}catch(System.ComponentModel.Win32Exception){}
    });
    var warnings=new List<string>();
    foreach(var x in live.ToArray()){
      bool expired=false;
      try{using var p=Process.GetProcessById(x.pid);expired=Stamp(p)!=x.stamp||p.HasExited;if(!expired)Add(x.pid);}catch{expired=true;}
      if(active.Contains((x.pid,x.id)))x.error="主输出已切换到此设备，已停止重复播放";
      if(expired||x.error!=null){if(x.error!=null)warnings.Add(x.error);live.Remove(x);x.Dispose();}
    }
    return new {apps,rows,warnings,copies=live.Select(x=>new{x.pid,x.id,x.gain}).ToArray()};
  }
  public static void Change(string op,int pid,string stamp,string id,int flow,int value,string key){
    if(op=="stopAll"){Stop();return;}
    using var p=Process.GetProcessById(pid);
    if(Stamp(p)!=stamp || p.HasExited || pid==Environment.ProcessId)throw new Exception("程序已重启，请刷新");
    var copy=live.Find(x=>x.pid==pid && x.id==id && x.stamp==stamp);
    if(op=="removeCopy"){if(copy!=null){live.Remove(copy);copy.Dispose();}return;}
    if(value<0||value>100||flow<0||flow>1)throw new ArgumentException();
    if(op=="copyGain"){if(copy==null)throw new Exception("输出已停止");copy.Gain(value);return;}
    bool found=false,changed=false,duplicate=false,render=false;
    Each((d,s,n)=>{
      if(n!=pid)return;
      found=true;
      if((int)d.DataFlow!=0)return;
      render=true;
      if(d.ID!=id)return;
      if((int)s.State==1)duplicate=true;
      if(s.GetSessionInstanceIdentifier!=key)return;
      if(op=="sessionLevel"){s.SimpleAudioVolume.Volume=value/100f;changed=true;}
      if(op=="sessionMute"){s.SimpleAudioVolume.Mute=value!=0;changed=true;}
    });
    if(!found)throw new Exception("程序音频会话已结束");
    if(op=="sessionLevel"||op=="sessionMute"){if(!changed)throw new Exception("播放设备已变化，请刷新");return;}
    using var en=new MMDeviceEnumerator();
    if(op=="route"){
      if(id!=""){
        using var target=en.GetDevice(id);
        if((int)target.DataFlow!=flow||target.State!=DeviceState.Active)throw new Exception("设备不可用");
      }
      if(flow==0 && copy!=null)throw new Exception("请先移除此设备的额外输出");
      policy.SwitchProcessTo(id,(Role)3,(Flow)flow,(uint)pid);
      if(!string.Equals(Pref(pid,flow),id,StringComparison.OrdinalIgnoreCase))throw new Exception("系统未应用路由，请检查应用内设置");
      return;
    }
    if(op!="addCopy"||!render||duplicate||copy!=null)throw new Exception("请选择其他播放设备");
    var dst=en.GetDevice(id);
    try{
      if(dst.DataFlow!=DataFlow.Render||dst.State!=DeviceState.Active)throw new Exception("请选择可用扬声器");
      live.Add(new Copy(pid,stamp,dst,value));
    }catch{dst.Dispose();throw;}
  }
}
