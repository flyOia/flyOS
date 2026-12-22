const fs = require("node:fs")
const path = require("node:path")
const {read} = require("../src/main/plugins.cjs")
const source = path.join(__dirname,"..","packages")
const ids = fs.readdirSync(source,{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>d.name)
const selected = process.argv[2]
if(selected && !ids.includes(selected)) throw Error("Unknown package")
for(const id of selected ? [selected] : ids) {
  const dir = path.join(source,id)
  const plugin = read(dir)
  if(plugin.id !== id) throw Error("Plugin ID mismatch")
  console.log(id,plugin.version)
  if(!selected) continue
  const target = path.join(__dirname,"..","plugins",id)
  fs.mkdirSync(path.dirname(target),{recursive:true})
  // Reserve the directory exclusively. Copy its children so cpSync never
  // sees an existing destination, including on Node versions that reject it.
  fs.mkdirSync(target)
  for(const entry of fs.readdirSync(dir)) {
    fs.cpSync(path.join(dir,entry),path.join(target,entry),{recursive:true,force:false,errorOnExist:true})
  }
  if(read(target).digest !== plugin.digest) throw Error("Copied plugin differs from source")
  fs.mkdirSync(path.join(__dirname,"..","data","plugins",id),{recursive:true})
}
