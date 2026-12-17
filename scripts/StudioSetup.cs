using System;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Drawing;
using System.Windows.Forms;
using System.Collections.Generic;
using System.Threading.Tasks;

class StudioSetup : Form {
    static readonly string Here=AppDomain.CurrentDomain.BaseDirectory;
    static Stream Resource(string name) {return Assembly.GetExecutingAssembly().GetManifestResourceStream(name);}
    static string Hash(Stream input) {
        using(var h=SHA256.Create()) return BitConverter.ToString(h.ComputeHash(input)).Replace("-","").ToLowerInvariant();
    }
    static bool Valid(string file,string expected) {
        if(!File.Exists(file)) return false;
        using(var f=File.OpenRead(file)) return Hash(f)==expected;
    }
    class Part {
        public string Name, Sha;
        public long Bytes;
        public Dictionary<string,string> Files=new Dictionary<string,string>();
    }
    static List<Part> Parts(bool gpu) {
        var list=new List<Part>();
        Part current=null;
        using(var r=new StreamReader(Resource("pins"))) {
            string line;
            while((line=r.ReadLine())!=null) {
                string[] a=line.Split('|');
                if(line.StartsWith("@")) {
                    current=new Part{Name=a[0].Substring(1),Sha=a[1],Bytes=long.Parse(a[2])};
                    if(gpu||!current.Name.StartsWith("gpu"))list.Add(current);
                } else current.Files.Add(a[1],a[0]);
            }
        }
        return list;
    }
    static string Local(string s) {
        if(s.Length<3||s[1]!=':'||s[2]!='\\'||new DriveInfo(s.Substring(0,1)).DriveType!=DriveType.Fixed)
            throw new IOException("请选择本机固定磁盘上的文件夹。");
        return Path.GetFullPath(s);
    }
    static Stream Source(string src,Part part) {
        if(!src.StartsWith("https://",StringComparison.OrdinalIgnoreCase))
            return File.OpenRead(Path.Combine(Local(src),part.Name));
        var url=new Uri(src.TrimEnd('/')+"/"+part.Name);
        var req=(HttpWebRequest)WebRequest.Create(url);
        req.Timeout=30000;req.ReadWriteTimeout=45000;req.AllowAutoRedirect=false;
        for(int i=0;i<6;i++) {
            var resp=(HttpWebResponse)req.GetResponse();
            if(resp.StatusCode==HttpStatusCode.OK)return resp.GetResponseStream();
            using(resp) {
                var next=new Uri(req.RequestUri,resp.Headers["Location"]);
                if(next.Scheme!="https")throw new IOException("请使用 HTTPS 组件源。");
                req=(HttpWebRequest)WebRequest.Create(next);
                req.AllowAutoRedirect=false;req.Timeout=30000;req.ReadWriteTimeout=45000;
            }
        }
        throw new IOException("下载地址重定向过多。");
    }
    static void Fetch(string src,Part p,string dst,Action<int,string> report) {
        using(var input=Source(src,p))
        using(var output=new FileStream(dst,FileMode.CreateNew,FileAccess.Write)) {
            var buf=new byte[262144];int n,last=-1;long count=0;
            while((n=input.Read(buf,0,buf.Length))>0) {
                count+=n;
                if(count>p.Bytes)throw new IOException("组件大小异常，请更换来源后重试。");
                output.Write(buf,0,n);
                int percent=(int)(count*100/p.Bytes);
                if(percent!=last){report(percent,"获取 "+p.Name+"  "+percent+"%");last=percent;}
            }
            if(count!=p.Bytes)throw new IOException("组件不完整，请重试。");
        }
    }
    public static void Install(string dst,string reuse,string src,bool gpu,Action<int,string> report) {
        dst=Local(dst);
        if(Directory.Exists(dst)||File.Exists(dst))throw new IOException("目标已存在，请指定一个新目录。");
        if(reuse!="")reuse=Local(reuse);
        string parent=Path.GetDirectoryName(dst);
        if(parent.Length>45)throw new IOException("安装路径过长，请选择短目录，例如 D:\\Apps。");
        string stage=Path.Combine(parent,"ss-"+Guid.NewGuid().ToString("N").Substring(0,12));
        if(Directory.Exists(stage))throw new IOException("临时目录冲突，请重试。");
        Directory.CreateDirectory(stage);
        var parts=Parts(gpu);
        try {
            int i=0;
            foreach(var p in parts) {
                Action<int,string> update=(n,msg)=>report((100*i+n)/parts.Count,(i+1)+"/"+parts.Count+"  "+msg);
                update(0,"检查 "+p.Name);
                bool embedded=p.Name=="app0.zip";
                var copied=new HashSet<string>();
                if(!embedded && reuse!="") {
                    foreach(var item in p.Files) {
                        string from=Path.Combine(reuse,item.Key),to=Path.Combine(stage,item.Key);
                        if(from.Length>=259 || !File.Exists(from))continue;
                        Directory.CreateDirectory(Path.GetDirectoryName(to));
                        using(var f=File.OpenRead(from)) {
                            if(Hash(f)!=item.Value)continue;
                            f.Position=0;
                            using(var output=File.Open(to,FileMode.CreateNew))f.CopyTo(output);
                        }
                        copied.Add(item.Key);
                        if(copied.Count%250==0)update(copied.Count*90/p.Files.Count,"校验并复用 "+p.Name);
                    }
                }
                if(copied.Count<p.Files.Count) {
                    string archive=Path.Combine(stage,p.Name);
                    if(!embedded)Fetch(src,p,archive,(n,msg)=>update(n/2,msg));
                    update(52,"校验 SHA-256  "+p.Name);
                    using(Stream file=embedded?Resource("app"):File.OpenRead(archive)) {
                        if(Hash(file)!=p.Sha)throw new IOException("校验失败，请确认组件来源后重试。");
                        file.Position=0;
                        using(var zip=new ZipArchive(file,ZipArchiveMode.Read)) {
                            int j=0;
                            foreach(var item in p.Files) {
                                if(++j%250==0)update(55+44*j/p.Files.Count,"展开 "+p.Name);
                                if(copied.Contains(item.Key))continue;
                                var entry=zip.GetEntry(item.Key);
                                string to=Path.Combine(stage,item.Key);
                                Directory.CreateDirectory(Path.GetDirectoryName(to));
                                using(var input=entry.Open())
                                using(var output=File.Open(to,FileMode.CreateNew))input.CopyTo(output);
                                if(!Valid(to,item.Value))throw new IOException("解压校验失败，请重试。");
                            }
                        }
                    }
                    if(!embedded)File.Delete(archive);
                } else update(100,"已复用 "+p.Name);
                i++;
            }
            if(!gpu) {
                string file=Path.Combine(stage,"portable.json");
                File.WriteAllText(file,File.ReadAllText(file).Replace("\"whisperx_cuda\": true","\"whisperx_cuda\": false"));
            }
            Directory.Move(stage,dst);
            report(100,"安装完成。请在新目录双击 字幕工作室.exe");
        } finally {
            if(Directory.Exists(stage))Directory.Delete(stage,true);
        }
    }

    TextBox Field(int y,string label,string value) {
        Controls.Add(new Label{Left=20,Top=y,Width=560,Text=label});
        var t=new TextBox{Left=20,Top=y+26,Width=475,Text=value};
        var b=new Button{Left=503,Top=y+24,Width=78,Height=29,Text="选择"};
        b.Click+=(s,e)=>{using(var f=new FolderBrowserDialog()){if(f.ShowDialog()==DialogResult.OK)t.Text=f.SelectedPath;}};
        Controls.Add(t);Controls.Add(b);return t;
    }
    bool busy;
    StudioSetup() {
        Text="字幕工作室 v"+Assembly.GetExecutingAssembly().GetName().Version.ToString(3)+" · 安装";ClientSize=new Size(610,400);
        Font=new Font("Microsoft YaHei UI",9);FormBorderStyle=FormBorderStyle.FixedDialog;
        MaximizeBox=false;StartPosition=FormStartPosition.CenterScreen;
        var dst=Field(16,"安装到新目录（请选择父目录，自动追加 Studio-1.2.0）","");
        dst.Text=Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var old=Field(82,"已有软件根目录（选填，只读复用匹配组件，请勿选项目）","");
        var source=Field(148,"缺失组件来源（本机 components 文件夹或 HTTPS 基址）",Path.Combine(Here,"components"));
        var gpu=new CheckBox{Left=20,Top=216,Width=550,Text="包含 NVIDIA GPU 加速组件（不勾选仅配置 CPU）",Checked=true};
        var status=new Label{Left=20,Top=254,Width=570,Height=47,Text="优先复用本机，缺少的组件按组获取。全新安装请预留 20 GB。"};
        var bar=new ProgressBar{Left=20,Top=306,Width=560};
        var go=new Button{Left=440,Top=345,Width=140,Height=36,Text="开始安装"};
        Controls.AddRange(new Control[]{gpu,status,bar,go});
        FormClosing+=(s,e)=>{e.Cancel=busy;};
        go.Click+=async(s,e)=>{
            if(go.Text=="关闭"){Close();return;}
            busy=true;
            foreach(Control c in Controls)if(c!=status&&c!=bar)c.Enabled=false;
            string folder=Path.Combine(dst.Text.Trim(),"Studio-1.2.0"),reuse=old.Text.Trim(),url=source.Text.Trim();
            bool enabled=gpu.Checked;
            try{
                await Task.Run(()=>Install(folder,reuse,url,enabled,(n,msg)=>Invoke(new Action(()=>{bar.Value=n;status.Text=msg;}))));
                go.Text="关闭";go.Enabled=true;
            }catch(Exception ex){
                status.Text=ex is WebException?"网络获取失败，检查 HTTPS 地址或选择本机组件目录后重试。":
                    ex is FileNotFoundException||ex is DirectoryNotFoundException?"缺少安装组件。请选择正确的组件源或指向已有完整安装。":
                    ex is IOException?ex.Message:"安装失败，请检查本机权限、磁盘空间和组件来源。";
                foreach(Control c in Controls)c.Enabled=true;
                go.Text="重试";
            }finally{busy=false;}
        };
    }
    [STAThread]static void Main(){
        ServicePointManager.SecurityProtocol=SecurityProtocolType.Tls12;
        Application.EnableVisualStyles();
        Application.Run(new StudioSetup());
    }
}
