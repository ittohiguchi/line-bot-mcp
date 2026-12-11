import { copyFileSync,constants } from 'node:fs';
try {
  copyFileSync(new URL('../project.example.json',import.meta.url),new URL('../project.local.json',import.meta.url),constants.COPYFILE_EXCL);
  console.log('project.local.jsonを作成しました。表示名とCloudflareの接続先を設定してください。');
} catch(error) {
  if (error.code==='EEXIST') console.log('既存のproject.local.jsonを使用します。上書きしていません。');
  else {console.error('Could not create project.local.json.');process.exitCode=1;}
}
