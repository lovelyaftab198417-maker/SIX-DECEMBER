export type MeshViewMode='solid'|'wireframe'|'overlay'|'adaptive'|'region';

export class ObjectGeometryViewer {
  private gl:WebGL2RenderingContext;private program:WebGLProgram;
  private positions:WebGLBuffer;private normals:WebGLBuffer;private indices:WebGLBuffer;
  private wires:WebGLBuffer;private normalLines:WebGLBuffer;
  private faceIndices=0;private wireIndices=0;private normalVertices=0;
  private center:[number,number,number]=[0,0,0];private size=1;
  constructor(private canvas:HTMLCanvasElement){const gl=canvas.getContext('webgl2',{antialias:true,preserveDrawingBuffer:true});
    if(!gl)throw Error('WebGL2 is unavailable.');this.gl=gl;
    const vertex=`#version 300 es
      layout(location=0) in vec3 aPosition;layout(location=1) in vec3 aNormal;
      uniform vec3 uCenter;uniform float uYaw,uPitch,uScale,uAspect;uniform vec2 uPan;
      out float vLight;out vec3 vPosition;
      void main(){vec3 p=aPosition-uCenter;float cy=cos(uYaw),sy=sin(uYaw),cp=cos(uPitch),sp=sin(uPitch);
        vec3 r=vec3(cy*p.x+sy*p.z,p.y,-sy*p.x+cy*p.z);
        r=vec3(r.x,cp*r.y-sp*r.z,sp*r.y+cp*r.z);
        vec3 n=vec3(cy*aNormal.x+sy*aNormal.z,aNormal.y,-sy*aNormal.x+cy*aNormal.z);
        n=vec3(n.x,cp*n.y-sp*n.z,sp*n.y+cp*n.z);
        vPosition=r;vLight=0.58+0.42*abs(dot(normalize(n),normalize(vec3(0.35,0.6,1.0))));
        gl_Position=vec4((r.xy*uScale+uPan)/vec2(uAspect,1.0),r.z*uScale*0.35,1.0);}`;
    const fragment=`#version 300 es
      precision highp float;in float vLight;in vec3 vPosition;uniform vec3 uColor;uniform bool uUnlit,uFlatShading;out vec4 color;
      void main(){vec3 n=normalize(cross(dFdx(vPosition),dFdy(vPosition)));
        float flatLight=0.58+0.42*abs(dot(n,normalize(vec3(0.35,0.6,1.0))));
        color=vec4(uColor*(uUnlit?1.0:(uFlatShading?flatLight:vLight)),1.0);}`;
    const compile=(type:number,source:string)=>{const shader=gl.createShader(type);if(!shader)throw Error('Shader allocation failed.');
      gl.shaderSource(shader,source);gl.compileShader(shader);if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(shader)||'Shader compile failed');return shader;};
    const program=gl.createProgram();if(!program)throw Error('WebGL program allocation failed.');
    gl.attachShader(program,compile(gl.VERTEX_SHADER,vertex));gl.attachShader(program,compile(gl.FRAGMENT_SHADER,fragment));gl.linkProgram(program);
    if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(program)||'WebGL link failed');this.program=program;
    const buffer=()=>{const item=gl.createBuffer();if(!item)throw Error('WebGL buffer allocation failed.');return item;};
    this.positions=buffer();this.normals=buffer();this.indices=buffer();this.wires=buffer();this.normalLines=buffer();
    gl.enable(gl.DEPTH_TEST);gl.clearColor(.05,.09,.13,1);
  }
  setMesh(vertices:Float32Array,faces:Uint32Array,normals:Float32Array):void{
    if(vertices.length%3||faces.length%3||normals.length!==vertices.length)throw Error('Mesh buffers are misaligned.');
    const gl=this.gl;gl.bindBuffer(gl.ARRAY_BUFFER,this.positions);gl.bufferData(gl.ARRAY_BUFFER,vertices,gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER,this.normals);gl.bufferData(gl.ARRAY_BUFFER,normals,gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,this.indices);gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,faces,gl.STATIC_DRAW);
    this.faceIndices=faces.length;
    // Include every unique edge. Numeric keys remain exact for <2^21 vertices.
    // This avoids the dotted sampling and halves closed-manifold overdraw.
    let wire:Uint32Array;
    if(vertices.length/3<2**21){const keys=new Float64Array(faces.length);
      let cursor=0;for(let i=0;i<faces.length;i+=3){const a=faces[i],b=faces[i+1],c=faces[i+2];
        for(let edge=0;edge<3;edge++){const u=edge===0?a:edge===1?b:c,v=edge===0?b:edge===1?c:a;
          const lo=Math.min(u,v),hi=Math.max(u,v);keys[cursor++]=lo*4294967296+hi;}}
      keys.sort();let unique=keys.length?1:0;for(let i=1;i<keys.length;i++)if(keys[i]!==keys[i-1])unique++;
      wire=new Uint32Array(unique*2);let used=0,last=-1;
      for(const key of keys){if(key===last)continue;last=key;const lo=Math.floor(key/4294967296);
        wire[used++]=lo;wire[used++]=key-lo*4294967296;}
    }else{wire=new Uint32Array(faces.length*2);let used=0;
      for(let i=0;i<faces.length;i+=3){const a=faces[i],b=faces[i+1],c=faces[i+2];
        wire.set([a,b,b,c,c,a],used);used+=6;}}
    this.wireIndices=wire.length;gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,this.wires);gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,wire,gl.STATIC_DRAW);
    const count=vertices.length/3,normalStride=Math.max(1,Math.ceil(count/1200));const lines=new Float32Array(Math.ceil(count/normalStride)*6);
    let lineUsed=0;let min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
    for(let i=0;i<vertices.length;i+=3)for(let axis=0;axis<3;axis++){min[axis]=Math.min(min[axis],vertices[i+axis]);max[axis]=Math.max(max[axis],vertices[i+axis]);}
    this.center=[(min[0]+max[0])/2,(min[1]+max[1])/2,(min[2]+max[2])/2];this.size=Math.max(...max.map((v,i)=>v-min[i]),.001);
    for(let i=0;i<count;i+=normalStride){const o=i*3,offset=lineUsed*3;
      for(let axis=0;axis<3;axis++){lines[offset+axis]=vertices[o+axis];lines[offset+3+axis]=vertices[o+axis]+normals[o+axis]*this.size*.035;}
      lineUsed+=2;}
    this.normalVertices=lineUsed;gl.bindBuffer(gl.ARRAY_BUFFER,this.normalLines);gl.bufferData(gl.ARRAY_BUFFER,lines.subarray(0,lineUsed*3),gl.STATIC_DRAW);
  }
  render(mode:MeshViewMode,showNormals:boolean,yaw:number,pitch:number,zoom:number,pan:[number,number],
    shading:'smooth'|'flat'='smooth',region?:[number,number,number,number]):void{
    const gl=this.gl,canvas=this.canvas;const width=canvas.clientWidth||640,height=canvas.clientHeight||480;
    if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height;}gl.viewport(0,0,width,height);
    gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);gl.useProgram(this.program);
    const uniform=(name:string)=>gl.getUniformLocation(this.program,name);
    gl.uniform3fv(uniform('uCenter'),this.center);gl.uniform1f(uniform('uYaw'),yaw);gl.uniform1f(uniform('uPitch'),pitch);
    gl.uniform1f(uniform('uScale'),1.65*zoom/this.size);gl.uniform1f(uniform('uAspect'),width/height);
    gl.uniform2fv(uniform('uPan'),pan);gl.enableVertexAttribArray(0);
    gl.bindBuffer(gl.ARRAY_BUFFER,this.positions);gl.vertexAttribPointer(0,3,gl.FLOAT,false,0,0);
    gl.bindBuffer(gl.ARRAY_BUFFER,this.normals);gl.enableVertexAttribArray(1);gl.vertexAttribPointer(1,3,gl.FLOAT,false,0,0);
    gl.uniform1i(uniform('uFlatShading'),shading==='flat'?1:0);
    if(mode==='solid'||mode==='overlay'||mode==='wireframe'||mode==='adaptive'||mode==='region'){
      if(mode==='wireframe')gl.colorMask(false,false,false,false);
      if(mode==='overlay'||mode==='adaptive'||mode==='region'){gl.enable(gl.POLYGON_OFFSET_FILL);gl.polygonOffset(1,1);}
      gl.uniform1i(uniform('uUnlit'),0);gl.uniform3f(uniform('uColor'),.67,.8,.9);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,this.indices);gl.drawElements(gl.TRIANGLES,this.faceIndices,gl.UNSIGNED_INT,0);
      if(mode==='wireframe')gl.colorMask(true,true,true,true);
      if(mode==='overlay'||mode==='adaptive'||mode==='region')gl.disable(gl.POLYGON_OFFSET_FILL);
    }if(mode!=='solid'){
      if(mode==='region'||mode==='adaptive'&&zoom<2){const box=mode==='region'&&region?region:
        [width*.3,height*.25,width*.4,height*.5] as [number,number,number,number];
        const scaleX=canvas.width/(canvas.clientWidth||width),scaleY=canvas.height/(canvas.clientHeight||height);
        const left=Math.max(0,Math.floor(box[0]*scaleX)),top=Math.max(0,Math.floor(box[1]*scaleY));
        const right=Math.min(width,Math.ceil((box[0]+box[2])*scaleX)),bottom=Math.min(height,Math.ceil((box[1]+box[3])*scaleY));
        gl.enable(gl.SCISSOR_TEST);gl.scissor(left,height-bottom,Math.max(0,right-left),Math.max(0,bottom-top));
      }
      gl.uniform1i(uniform('uUnlit'),1);gl.uniform3f(uniform('uColor'),.3,.85,.92);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,this.wires);gl.drawElements(gl.LINES,this.wireIndices,gl.UNSIGNED_INT,0);}
    gl.disable(gl.SCISSOR_TEST);
    if(showNormals){gl.uniform1i(uniform('uUnlit'),1);gl.uniform3f(uniform('uColor'),1,.72,.22);
      gl.disableVertexAttribArray(1);gl.vertexAttrib3f(1,0,0,1);gl.bindBuffer(gl.ARRAY_BUFFER,this.normalLines);
      gl.vertexAttribPointer(0,3,gl.FLOAT,false,0,0);gl.drawArrays(gl.LINES,0,this.normalVertices);}
  }
  dispose():void{const gl=this.gl;for(const buffer of [this.positions,this.normals,this.indices,this.wires,this.normalLines])gl.deleteBuffer(buffer);
    gl.deleteProgram(this.program);}
}
