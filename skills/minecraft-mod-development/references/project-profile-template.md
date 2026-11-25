# Project Profile Template

Use this template to avoid re-discovering version and loader facts in long
Minecraft modding sessions. Keep project-specific profiles in the project
workspace, not in this distributed skill package.

```text
Project:
Workspace root (projectPath):
Mod ID:
Base package:

Minecraft version:
Java version:
Mapping namespace:              (26.1 and later: mojang)
Minecraft artifactId:           (from artifact-resolve, with mappingApplied)
Dependency artifactIds:         (group:name -> artifactId)

Loader(s):
Fabric Loader:
Fabric API:
NeoForge:
Architectury API:
Other library coordinates:      (full group:name as the build declares it)

Modules:
- common:
- fabric:
- neoforge:

Resource layout:
Datagen task(s):
GameTest task(s):
Client run task(s):

Common verification commands:
- ./gradlew build
- ./gradlew :<module>:compileJava
- ./gradlew :<module>:test

Fallback source jars/cache paths:
Known runtime validation gaps:
```

Fill only values confirmed from workspace files, tool replies, logs, or
user-provided project documentation.
