using System;
using System.Diagnostics;
using System.Windows.Automation;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
class MaaControl {
 [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd,int cmd);
 [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
 delegate bool Callback(IntPtr hwnd,IntPtr arg);
 [DllImport("user32.dll")] static extern bool EnumWindows(Callback cb,IntPtr arg);
 [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr hwnd,out int id);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd,StringBuilder text,int count);
 static int Main(string[] args) {
  Console.OutputEncoding=new UTF8Encoding(false);
  try {
   int pid=int.Parse(args[0]);
   var p=Process.GetProcessById(pid);
   if(p.ProcessName!="MAA")return 5;
   for(int attempt=0;attempt<3;attempt++){
   IntPtr handle=IntPtr.Zero;
   EnumWindows(delegate(IntPtr h,IntPtr arg){
    int id;GetWindowThreadProcessId(h,out id);
    if(id==pid){
     var text=new StringBuilder(512); GetWindowText(h,text,512);
     if(text.ToString().Contains("MAA - ")){handle=h;return false;}
    }
    return true;
   },IntPtr.Zero);
   if(handle==IntPtr.Zero)return 2;
   {
    var w=AutomationElement.FromHandle(handle);
    if(args[1]=="inspect")Console.WriteLine(w.Current.Name.Split('#')[0]+" "+w.Current.IsEnabled);
    if(!w.Current.Name.Contains("MAA - ")) continue;
    var hwnd=(IntPtr)w.Current.NativeWindowHandle;
    if(args[1]=="open"){ShowWindowAsync(hwnd,9);SetForegroundWindow(hwnd);return 0;}
    if(!w.Current.IsEnabled)return 3;
    AutomationElement tab=null;
    var nodes=w.FindAll(TreeScope.Descendants,Condition.TrueCondition);
    foreach(AutomationElement n in nodes){
     string name=n.Current.Name;
     if(n.Current.ControlType==ControlType.Text && name=="一键长草")tab=n;
     if(n.Current.ControlType==ControlType.Button && name.Trim()=="Link Start!" && n.Current.IsEnabled && args[1]!="inspect"){
       if(args[1]!="start")return 0;
       try{
         var invoke=(InvokePattern)n.GetCurrentPattern(InvokePattern.Pattern);
         invoke.Invoke();
       }catch{
         // Clicking switches MAA into running state and invalidates the WPF element; worker confirms via logs.
       }
       return 0;
     }
     if(args[1]=="inspect" && (n.Current.ControlType==ControlType.Button || name.Contains("一键")||name.Contains("Link")))Console.WriteLine(n.Current.ControlType.ProgrammaticName+" "+name+" "+n.Current.AutomationId+" "+n.Current.IsEnabled);
    }
    if(tab!=null && args[1]=="ready")return 6;
    if(tab!=null && (args[1]=="start"||args[1]=="inspect"||args[1]=="select") && attempt==0){
      for(int i=0;tab!=null && i<6;i++,tab=TreeWalker.ControlViewWalker.GetParent(tab)){
       if(args[1]=="inspect")Console.WriteLine(tab.Current.ControlType.ProgrammaticName);
       if(args[1]=="inspect")continue;
       object pattern;
       if(tab.TryGetCurrentPattern(SelectionItemPattern.Pattern,out pattern)){((SelectionItemPattern)pattern).Select();break;}
      }
    }
   }
   if(args[1]!="start")break;
   Thread.Sleep(600);
   }
   return 2;
  }catch(Exception e){Console.WriteLine(e.GetType().Name);return 4;}
 }
}
