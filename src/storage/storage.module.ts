import { Module } from '@nestjs/common';
import { MinioStorageAdapter } from './minio-storage.adapter';
import { OBJECT_STORAGE } from './object-storage.interface';

@Module({
  providers: [
    MinioStorageAdapter,
    {
      provide: OBJECT_STORAGE,
      useExisting: MinioStorageAdapter,
    },
  ],
  exports: [OBJECT_STORAGE],
})
export class StorageModule {}
