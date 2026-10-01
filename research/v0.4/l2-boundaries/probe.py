"""Research #107 orchestration. Creates only uniquely named, private test resources."""
import datetime, hashlib, json, os, pathlib, subprocess, sys, tempfile, uuid

HERE=pathlib.Path(__file__).resolve().parent
OUT=pathlib.Path(sys.argv[1]).resolve()
OUT.mkdir(parents=True,exist_ok=True)
PREFIX="runx-r107-"+uuid.uuid4().hex[:10]
commands=[];containers=[];networks=[];builders=[];checks=[];metadata={}

def run(args, expected=0):
    result=subprocess.run(args,text=True,encoding="utf-8",errors="replace",capture_output=True,timeout=180)
    index=len(commands)+1
    record=dict(index=index,args=args,exit_code=result.returncode)
    commands.append(record)
    (OUT/f"command-{index:02}.txt").write_text(result.stdout+"\nSTDERR\n"+result.stderr,encoding="utf-8")
    print(f"[{index}] {args[0]} {args[1] if len(args)>1 else ''}: rc={result.returncode}",flush=True)
    if expected is not None and result.returncode!=expected:
        raise RuntimeError(f"command {index}: expected {expected}, got {result.returncode}; see command log")
    return result

def docker(*args,expected=0): return run(["docker",*args],expected)
def inspect(image):return json.loads(docker("image","inspect",image).stdout)[0]
def check(name,condition):
    if not condition:raise AssertionError(name)
    checks.append(name)

try:
    metadata["tested_sha"]=run(["git","rev-parse","HEAD"]).stdout.strip()
    metadata["baseline"]="dcfc61b41d4c36f98926cf589b6fa0e47d9ad127"
    metadata["started_utc"]=datetime.datetime.now(datetime.timezone.utc).isoformat()
    metadata["docker_version"]=docker("version","--format","{{json .}}").stdout.strip()
    metadata["buildx_version"]=docker("buildx","version").stdout.strip()
    metadata["dependencies"]={image:inspect(image)["Id"] for image in ["alpine:3.21","python:3.12-slim","node:24-alpine","ecf-n002-worker:local"]}
    for image,script,label in [("python:3.12-slim","workspace.py","H2"),("node:24-alpine","publication.mjs","H3")]:
        image_id=metadata["dependencies"][image]
        binary="python" if label=="H2" else "node"
        result=docker("run","--rm","--network","none","--mount",f"type=bind,source={HERE},target=/probe,readonly",image_id,binary,f"/probe/{script}")
        body=json.loads(result.stdout)
        check(label+"-PASS",body["status"]=="PASS")
        (OUT/f"{label}.json").write_text(json.dumps(body,indent=2),encoding="utf-8")

    # H4: real shared kernel netns and real nftables. No production network is touched.
    network=PREFIX+"-net";docker("network","create","--internal",network);networks.append(network)
    target=PREFIX+"-target";containers.append(target)
    docker("run","-d","--name",target,"--network",network,metadata["dependencies"]["python:3.12-slim"],"python","-m","http.server","8080")
    target_info=json.loads(docker("inspect",target).stdout)[0]
    target_ip=target_info["NetworkSettings"]["Networks"][network]["IPAddress"]
    holder=PREFIX+"-holder";containers.append(holder)
    docker("run","-d","--name",holder,"--network",network,"--cap-add","NET_ADMIN","--entrypoint","sleep",metadata["dependencies"]["ecf-n002-worker:local"],"600")
    nft=f'table inet runx_r107 {{\n chain output {{\n type filter hook output priority 0; policy drop;\n ip daddr 169.254.169.254 counter drop;\n oifname "lo" accept;\n ct state established,related accept;\n ip daddr {target_ip} tcp dport 8080 counter accept;\n counter drop;\n }}\n}}\n'
    rules_file=OUT/"nft-rules.txt";rules_file.write_bytes(nft.encode("utf-8"))
    docker("cp",str(rules_file),holder+":/tmp/rules")
    docker("exec",holder,"nft","-f","/tmp/rules")
    holder_ns=docker("exec",holder,"readlink","/proc/self/ns/net").stdout.strip()
    client_image=metadata["dependencies"]["python:3.12-slim"]
    def client(code,network_mode=None,expected=0):
        return docker("run","--rm","--cap-drop","ALL","--network",network_mode or "container:"+holder,client_image,"python","-c",code,expected=expected)
    ns=client("import os; print(os.readlink('/proc/self/ns/net'))").stdout.strip()
    check("H4-exact-namespace-inode",holder_ns==ns)
    # Explicit target readiness independent of blocked external destinations.
    allowed=client(f"import urllib.request; print(urllib.request.urlopen('http://{target_ip}:8080',timeout=3).status)")
    check("H4-allowed-packet",allowed.stdout.strip()=="200")
    denied=client(f"import socket; s=socket.socket(); s.settimeout(1); s.connect(('{target_ip}',8081))",expected=None)
    check("H4-unapproved-port-blocked",denied.returncode!=0 and "TimeoutError" in denied.stderr)
    metadata_block=client("import socket; s=socket.socket(); s.settimeout(1); s.connect(('169.254.169.254',80))",expected=None)
    check("H4-metadata-blocked",metadata_block.returncode!=0)
    nft_live=docker("exec",holder,"nft","-j","list","table","inet","runx_r107").stdout
    (OUT/"nft-before-cut.json").write_text(nft_live,encoding="utf-8")
    counters=[e["counter"]["packets"] for item in json.loads(nft_live)["nftables"] if "rule" in item for e in item["rule"].get("expr",[]) if "counter" in e]
    check("H4-real-packet-counters",sum(counters)>0)
    docker("exec",holder,"nft","flush","chain","inet","runx_r107","output")
    cut=docker("exec",holder,"nft","-j","list","table","inet","runx_r107").stdout
    (OUT/"nft-cut.json").write_text(cut,encoding="utf-8")
    blocked=client(f"import socket; s=socket.socket(); s.settimeout(1); s.connect(('{target_ip}',8080))",expected=None)
    check("H4-verified-cut-blocks-previously-allowed",blocked.returncode!=0 and "TimeoutError" in blocked.stderr)
    bad=client("print('SHOULD_NOT_RUN')","container:"+PREFIX+"-absent",expected=None)
    check("H4-missing-owner-no-bridge-fallback",bad.returncode!=0 and "SHOULD_NOT_RUN" not in bad.stdout)
    (OUT/"H4.json").write_text(json.dumps(dict(status="PASS",holder_namespace=holder_ns,workload_namespace=ns,checks=[c for c in checks if c.startswith("H4")],limit="namespace/nft primitive only; not complete N002/product/cloud validation"),indent=2),encoding="utf-8")

    # H1: real Buildx + actual OCI registry. Loopback-only published port.
    if docker("image","inspect","registry:2",expected=None).returncode!=0:docker("pull","registry:2")
    registry=PREFIX+"-registry";containers.append(registry)
    docker("run","-d","--name",registry,"-p","127.0.0.1::5000","registry:2")
    registry_info=json.loads(docker("inspect",registry).stdout)[0]
    port=registry_info["NetworkSettings"]["Ports"]["5000/tcp"][0]["HostPort"]
    build_network=PREFIX+"-buildnet";docker("network","create",build_network);networks.append(build_network)
    docker("network","connect",build_network,registry)
    repository=f"{registry}:5000/runx-r107"
    config=OUT/"buildkit.toml"
    config.write_bytes(f'[registry."{registry}:5000"]\n  http = true\n  insecure = true\n'.encode())
    builder=PREFIX+"-builder";builders.append(builder)
    docker("buildx","create","--name",builder,"--driver","docker-container","--driver-opt","network="+build_network,"--buildkitd-config",str(config),"--bootstrap")
    runtime=PREFIX+"-runtime";containers.append(runtime)
    if docker("image","inspect","docker:29-dind",expected=None).returncode!=0:docker("pull","docker:29-dind")
    docker("run","-d","--privileged","--name",runtime,"--network",build_network,"--entrypoint","dockerd","docker:29-dind","--host=unix:///var/run/docker.sock","--insecure-registry="+registry+":5000")
    docker("exec",runtime,"sh","-c","for i in $(seq 1 30); do docker info >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1")
    metadata["dependencies"]["docker:29-dind"]=inspect("docker:29-dind")["Id"]
    metadata["dependencies"]["registry:2"]=inspect("registry:2")["Id"]
    base=inspect("alpine:3.21")["RepoDigests"][0]
    with tempfile.TemporaryDirectory(prefix=PREFIX) as temp:
        context=pathlib.Path(temp)
        (context/"Dockerfile").write_text(f'FROM {base} AS runtime\nARG WORD\nCOPY included.txt /value.txt\nCOPY . /context\nRUN printf "%s" "$WORD" > /word.txt\nFROM runtime AS forbidden\nRUN exit 99\n',encoding="utf-8")
        (context/".dockerignore").write_text("ignored.txt\n",encoding="utf-8")
        (context/"included.txt").write_text("source-A",encoding="utf-8")
        (context/"ignored.txt").write_text("must-not-enter-image",encoding="utf-8")
        def build(word,name,expected=0):
            metadata_path=OUT/(name+".json")
            return docker("buildx","build","--builder",builder,"--platform","linux/amd64","--target","runtime","--build-arg","WORD="+word,"--provenance=false","--metadata-file",str(metadata_path),"--push","-t",repository+":"+name,str(context),expected=expected),metadata_path
        _,meta1=build("alpha","alpha")
        digest=json.loads(meta1.read_text())["containerimage.digest"]
        check("H1-result-manifest-digest",digest.startswith("sha256:") and len(digest)==71)
        docker("exec",runtime,"docker","pull",repository+"@"+digest)
        output=docker("exec",runtime,"docker","run","--rm","--network","none",repository+"@"+digest,"sh","-c","cat /word.txt; cat /value.txt; test ! -e /context/ignored.txt; test -f /context/included.txt").stdout
        check("H1-target-argument-context-ignore",output=="alphasource-A")
        _,meta2=build("beta","beta")
        digest2=json.loads(meta2.read_text())["containerimage.digest"]
        check("H1-changed-build-input-new-result",digest2!=digest)
        (context/"included.txt").unlink()
        failed,_=build("failure","failure",expected=None)
        check("H1-build-failure-no-ready-result",failed.returncode!=0 and not (OUT/"failure.json").exists())
        missing=docker("exec",runtime,"docker","pull",repository+"@sha256:"+"0"*64,expected=None)
        check("H1-unpublished-digest-fails-materialization",missing.returncode!=0)
        (OUT/"H1.json").write_text(json.dumps(dict(status="PASS",digest=digest,changed_digest=digest2,base=base,checks=[c for c in checks if c.startswith("H1")],limit="private local registry, trusted fixture build; no cloud/secret/production publication claim"),indent=2),encoding="utf-8")
    metadata["status"]="PASS"
except Exception as error:
    metadata["status"]="FAIL"
    metadata["error"]=str(error)
    print(str(error),file=sys.stderr)
finally:
    for builder in reversed(builders):docker("buildx","rm",builder,expected=None)
    for container in reversed(containers):docker("rm","-f",container,expected=None)
    for network in reversed(networks):docker("network","rm",network,expected=None)
    metadata["checks"]=checks
    metadata["commands"]=commands
    (OUT/"result.json").write_text(json.dumps(metadata,indent=2),encoding="utf-8")
    inventory={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(OUT.iterdir()) if p.is_file() and p.name!="SHA256SUMS.json"}
    (OUT/"SHA256SUMS.json").write_text(json.dumps(inventory,indent=2),encoding="utf-8")
    print(json.dumps(dict(status=metadata["status"],checks=len(checks),output=str(OUT)),indent=2),flush=True)
sys.exit(0 if metadata["status"]=="PASS" else 1)
