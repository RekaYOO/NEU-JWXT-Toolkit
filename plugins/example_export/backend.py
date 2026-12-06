from fastapi import HTTPException


def describe():
    return {"id": "example-export", "host_api": 1}


def preview(_account, body):
    if body:
        raise HTTPException(422, "预览不需要参数")
    return {"text": "姓名,记录\n虚构同学,示例"}


business_operations = {"preview": preview}
