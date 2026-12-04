import { promises as fs } from 'fs';

/**
 * 文件系统服务
 * 负责所有文件操作相关的功能
 */
export class FSService {
  constructor() {
    console.log('FSService: 正在初始化...');
  }

  /**
   * 读取文件内容
   */
  async readFile(filePath: string): Promise<string> {
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      return content;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '未知错误';
      throw new Error(`读取文件失败: ${errorMessage}`);
    }
  }

  /**
   * 写入文件内容
   */
  async writeFile(filePath: string, content: string): Promise<{ success: boolean }> {
    try {
      await fs.writeFile(filePath, content, 'utf-8');
      return { success: true };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '未知错误';
      throw new Error(`写入文件失败: ${errorMessage}`);
    }
  }

  /**
   * 确保目录存在
   */
  async ensureDir(dirPath: string): Promise<{ success: boolean }> {
    try {
      await fs.mkdir(dirPath, { recursive: true });
      return { success: true };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '未知错误';
      throw new Error(`创建目录失败: ${errorMessage}`);
    }
  }

  /**
   * 获取文件状态
   */
  async stat(filePath: string): Promise<{ size: number; mtime: Date }> {
    try {
      const stats = await fs.stat(filePath);
      return { 
        size: stats.size, 
        mtime: stats.mtime 
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '未知错误';
      throw new Error(`获取文件状态失败: ${errorMessage}`);
    }
  }

  /**
   * 读取目录
   */
  async readDir(dirPath: string): Promise<string[]> {
    try {
      const files = await fs.readdir(dirPath);
      return files;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '未知错误';
      throw new Error(`读取目录失败: ${errorMessage}`);
    }
  }

  /**
   * 删除文件
   */
  async unlink(filePath: string): Promise<{ success: boolean }> {
    try {
      await fs.unlink(filePath);
      return { success: true };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '未知错误';
      throw new Error(`删除文件失败: ${errorMessage}`);
    }
  }

  /**
   * 复制文件（覆盖已存在的同名文件由调用方决定，这里直接覆盖）。
   */
  async copyFile(source: string, target: string): Promise<{ success: boolean }> {
    try {
      await fs.copyFile(source, target);
      return { success: true };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '未知错误';
      throw new Error(`复制文件失败: ${errorMessage}`);
    }
  }

  /**
   * 探测目录是否可写：先确保目录存在，再实际写一个临时文件后删除。
   * Windows 上 fs.access(W_OK) 判断不准，实际写一次最可靠。
   */
  async isWritable(dirPath: string): Promise<boolean> {
    const probe = `${dirPath}/.xiaoma-guohe-write-probe-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      await fs.mkdir(dirPath, { recursive: true });
      await fs.writeFile(probe, 'ok', 'utf-8');
      return true;
    } catch {
      return false;
    } finally {
      try {
        await fs.unlink(probe);
      } catch {
        // 探测文件可能压根没创建成功，删不掉就算了
      }
    }
  }
}

// 单例模式
export const fsService = new FSService();
